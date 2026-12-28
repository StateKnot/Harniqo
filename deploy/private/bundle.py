#!/usr/bin/env python3
"""Build on a connected Linux machine, verify and install without a registry."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile

NODE = 'node-v24.22.1-linux-x64'
NODE_SHA = '6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6'
CONFIGS = {
    'seaweed': 'sha256:b39b5647985c72a7186fdefacffd024f7f2f5b3d94bcbff6a49cd0895fab3886',
    'bao': 'sha256:7f2e615f18a78342c07a09b9079f90f1d43cd3e78dd29b577dd6dcf2b38b4b40',
    'postgres': 'sha256:7296f210ae81031ec955dbad9a67a84fe958572a2153b8d0826a647522904dc1',
    'identity': 'sha256:909341c6881cbf498410217bfafa3fc70b37a653dc5588befc7737ceb61974a4',
    'proxy': 'sha256:1ae82dcc4a34bcd976195b3c4c5a6b7e569505527a1e2a28c2101e032159a5c7',
}
IMAGES = {
    'seaweed': 'chrislusf/seaweedfs@sha256:58259df0b7271a0143c8e98f0faf0326a6049d8791cb26bb93457d13fab8c485',
    'bao': 'openbao/openbao@sha256:e4041d79e8d97bb94101afcaf3aee114717f4173ca2c68576ef6c815aaa5475f',
    'postgres': 'postgres@sha256:67f41722b7a8cbdb868a44a4995c846eddfdc2973bccb291ce937dce88ad5675',
    'identity': 'quay.io/keycloak/keycloak@sha256:723b1d6e254c0fc96d5cffec860c7e0744d6a3277822b865bb538cf891575e41',
    'proxy': 'nginx@sha256:dc5069ad14f19660b141b21236140b91656bf89bbc3e2417c70ae650cd66104c',
}
# Linux amd64 child manifests of the pinned upstream indexes. For a
# single-platform source the upstream digest is already the manifest.
AMD64_MANIFESTS = {
    'postgres': 'sha256:d13db94ae661d517c5ed57c509a578d5ea64aae639871ba25294f4f42d83de28',
    'identity': 'sha256:c126f032d43b941ed7c5ccca7d6571596d8eab84d748afd7c86989e48ef07b8f',
    'proxy': 'sha256:862dc06c359bfe5d3211e4106269f040d261e269e58ebf17060d8328c45067c0',
}
SOURCES = ['LICENSE', 'package.json', '.npmrc', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
           'apps/control-plane', 'apps/model-egress', 'apps/runner', 'packages', 'deploy',
           'scripts/deploy', 'scripts/qualification/fetch_ubuntu_image.py', 'docs/compliance', 'images/README.md']
REQUIREMENTS = 'apps/runner/evaluation/requirements.lock'
FORMAT = 'harniqo.linux-amd64.v1'


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def run(*args, cwd=None, env=None):
    return subprocess.check_output(args, cwd=cwd, env=env, text=True, stdin=subprocess.DEVNULL).strip()


def image_info(ref):
    raw = json.loads(run('docker', 'image', 'inspect', ref))[0]
    require(raw['Os'] == 'linux' and raw['Architecture'] == 'amd64', 'Linux amd64 image required')
    require(re.fullmatch('sha256:[0-9a-f]{64}', raw['Id']), 'invalid image identity')
    return raw


def platform_ref(name):
    if name in AMD64_MANIFESTS:
        return IMAGES[name].split('@')[0] + '@' + AMD64_MANIFESTS[name]
    return IMAGES[name]


def image_ids(name):
    return (platform_ref(name).split('@')[1], IMAGES[name].split('@')[1], CONFIGS[name])


def export_image(directory, name, offline):
    ref = platform_ref(name)
    if not offline:
        run('docker', 'image', 'pull', '--platform=linux/amd64', ref)
    try:
        image = image_info(ref)
    except subprocess.CalledProcessError:
        # Existing offline builders may have pulled the original index only.
        if not offline or ref == IMAGES[name]:
            raise
        ref = IMAGES[name]
        image = image_info(ref)
    require(ref in (image['RepoDigests'] or []) and image['Id'] in image_ids(name), 'unexpected upstream digest')
    target = directory / (name + '.tar')
    run('docker', 'image', 'save', '-o', target, ref)
    # A docker archive can lose RepoDigests on import. Keep the config hash,
    # which identifies the exact filesystem layers and command independently.
    with tarfile.open(target) as archive:
        entries = json.load(archive.extractfile('manifest.json'))
        require(len(entries) == 1, 'expected one platform per Docker archive')
        config = archive.extractfile(entries[0]['Config']).read()
        require(json.loads(config)['architecture'] == 'amd64', 'wrong platform')
    require('sha256:' + hashlib.sha256(config).hexdigest() == CONFIGS[name], 'unexpected platform config')
    return {'source': IMAGES[name], 'id': image['Id'], 'config': CONFIGS[name]}


def check_runtime(root):
    node = root / 'node/bin/node'
    require(run(node, '--version') == 'v24.22.1', 'wrong Node')
    for script in ('scripts/deploy/grading_slot.py', 'scripts/deploy/workspace_vm_slot.py',
                   'deploy/private/resources.py', 'deploy/private/execution.py'):
        run(sys.executable, '-I', '-B', root/script, '--help', cwd=root)
    run(node, '--input-type=module', '-e',
        "await import('./apps/control-plane/workbench-runtime.ts');"
        "await import('./apps/control-plane/main-runner-api.ts');"
        "await import('./apps/runner/supervisor/service.mjs');"
        "await import('./deploy/workbench/bootstrap.mjs');", cwd=root)


def runtime(repo, revision, output, pnpm, offline):
    node_archive = repo / 'images/toolchains/node/v24.22.1' / (NODE + '.tar.xz')
    require(digest(node_archive) == NODE_SHA, 'unexpected Node archive')
    with tempfile.TemporaryDirectory(dir=output) as tmp:
        # A detached builder can share images/private through a directory link.
        # Compare resolved package links against the same physical staging root.
        root = Path(tmp).resolve(strict=True)
        source = root / 'source.tar'
        run('git', 'archive', '--output', source, revision, '--', *SOURCES, cwd=repo)
        with tarfile.open(source) as archive:
            archive.extractall(root, filter='data')
        source.unlink()
        with tarfile.open(node_archive) as archive:
            for rel in ('bin/node', 'LICENSE', 'README.md'):
                archive.extract(NODE + '/' + rel, root, filter='data')
        (root / NODE).rename(root / 'node')
        node = root / 'node/bin/node'
        env = dict(os.environ, PATH=str(node.parent) + os.pathsep + os.environ['PATH'],
                   CI='true', npm_config_manage_package_manager_versions='false')
        require(run(node, pnpm, '--version', cwd=root, env=env) == '11.5.2', 'wrong pnpm')
        # pnpm 11 also needs its lockfile policy cache. A missing entry can
        # cause registry retries even with a complete offline content store.
        try:
            # Default .bin wrappers embed the temporary builder root in NODE_PATH.
            run(node, pnpm, 'install', '--frozen-lockfile', '--prod', '--ignore-scripts',
                '--config.prefer-symlinked-executables=true',
                '--package-import-method=copy', *(['--offline', '--fetch-retries=0'] if offline else []),
                cwd=root, env=env)
        except subprocess.CalledProcessError as exc:
            if not offline:
                raise
            code = re.search(r'\bERR_PNPM_[A-Z0-9_]+\b', exc.stdout or '')
            detail = code[0] if code else f'exit {exc.returncode}'
            raise ValueError(f'offline pnpm install failed ({detail}); check the pinned lockfile, '
                             'pnpm store and lockfile verification cache. See deploy/private/README.md') from exc
        # Avoid embedding package manager state, host paths or installer logs.
        for name in ('.modules.yaml', '.pnpm-workspace-state-v1.json'):
            (root / 'node_modules' / name).unlink(missing_ok=True)
        for p in root.rglob('*'):
            if p.parent.name == '.bin' and p.parent.parent.name == 'node_modules':
                require(p.is_symlink(), 'expected a portable pnpm executable link')
            if p.is_symlink():
                require(not os.path.isabs(os.readlink(p)) and p.resolve(strict=True).is_relative_to(root),
                        'nonportable runtime link')
        check_runtime(root)
        with tarfile.open(output / 'runtime.tar.gz', 'w:gz', compresslevel=3, dereference=False) as archive:
            archive.add(root, arcname='runtime')


def pip(*args):
    # Do not consult the builder's user/global indexes, config or cached wheels.
    env = {k: v for k, v in os.environ.items() if not k.startswith(('PIP_', 'PYTHON'))}
    env['PIP_CONFIG_FILE'] = os.devnull
    run(sys.executable, '-I', '-m', 'pip', '--disable-pip-version-check', '--no-cache-dir', *args, env=env)


def build(args):
    repo = Path.cwd()
    revision = run('git', 'rev-parse', '--verify', 'HEAD', cwd=repo)
    require(Path(__file__).resolve() == repo / 'deploy/private/bundle.py' and
            not run('git', 'status', '--porcelain', '--', *SOURCES), 'build from clean committed sources')
    base = repo / 'images/private'
    base.mkdir(exist_ok=True, parents=True)
    target = base / (revision + '-' + args.identity)
    require(not target.exists(), 'release already exists')
    with tempfile.TemporaryDirectory(dir=base) as tmp:
        output = Path(tmp) / 'release'
        output.mkdir()
        runtime(repo, revision, output, args.pnpm.resolve(strict=True), args.offline)
        names = []
        if args.identity != 'runner':
            require(not args.offline or args.wheels, 'offline build requires local wheel directory')
            pip('download', '--dest', output / 'wheels', '--require-hashes', '--only-binary=:all:',
                *(['--no-index', '--find-links', args.wheels.resolve(strict=True)] if args.wheels else
                  ['--index-url', 'https://pypi.org/simple']), '-r', repo / REQUIREMENTS)
            names = list(IMAGES) if args.identity == 'standalone' else ['postgres', 'seaweed', 'bao']
        images = {k: export_image(output, k, args.offline) for k in names}
        shutil.copyfile(__file__, output / 'bundle.py')
        files = {str(p.relative_to(output)): digest(p) for p in sorted(output.rglob('*')) if p.is_file()}
        manifest = dict(format=FORMAT, revision=revision, identity=args.identity, images=images,
                        node=NODE_SHA, files=files, pnpm_lock=digest(repo / 'pnpm-lock.yaml'),
                        harbor_lock=digest(repo / REQUIREMENTS))
        (output / 'release.json').write_text(json.dumps(manifest, indent=2) + '\n')
        output.rename(target)
    print(json.dumps({'release': target.name, 'sha256': digest(target / 'release.json'),
                      'installer_sha256': digest(target / 'bundle.py')}))


def verify(folder, expected):
    path = folder / 'release.json'
    require(re.fullmatch('[a-f0-9]{64}', expected) and not path.is_symlink() and
            digest(path) == expected, 'release manifest digest mismatch')
    meta = json.loads(path.read_text())
    require(meta['format'] == FORMAT and meta['node'] == NODE_SHA and
            re.fullmatch('[a-f0-9]{40}', meta['revision']) and meta['identity'] in ('standalone', 'external', 'runner'),
            'incompatible release')
    names = {'standalone': set(IMAGES), 'external': {'postgres', 'seaweed', 'bao'}, 'runner': set()}[meta['identity']]
    require(set(meta['images']) == names, 'wrong image inventory')
    for name, item in meta['images'].items():
        require(item['source'] == IMAGES[name] and item['config'] == CONFIGS[name] and
                item['id'] in image_ids(name), 'unapproved source')
    files = meta['files']
    fixed = {'bundle.py', 'runtime.tar.gz'} | {k + '.tar' for k in names}
    wheels = set(files) - fixed
    require(fixed <= set(files) and bool(wheels) == bool(names) and all(re.fullmatch(r'wheels/[\w.+-]+\.whl', f) for f in wheels),
            'missing payload or invalid filename')
    found = set()
    for p in folder.rglob('*'):
        require(not p.is_symlink() and (p.is_file() or p == folder / 'wheels' and p.is_dir()), 'unexpected file type')
        if p.is_file() and p != path:
            name = str(p.relative_to(folder))
            require(name in files and digest(p) == files[name], 'unlisted or corrupt payload')
            found.add(name)
    require(found == set(files), 'missing payload')
    return meta


def extract_runtime(folder, meta, destination):
    require(destination.is_absolute() and destination.resolve() == destination and not destination.exists()
            and not destination.is_symlink() and destination.parent.is_dir(), 'use a new absolute physical path')
    with tempfile.TemporaryDirectory(dir=destination.parent) as tmp:
        root = Path(tmp) / 'runtime'
        with tarfile.open(folder / 'runtime.tar.gz') as archive:
            archive.extractall(tmp, filter='data')
        require(digest(root / REQUIREMENTS) == meta['harbor_lock'] and
                digest(root / 'pnpm-lock.yaml') == meta['pnpm_lock'], 'wrong source locks')
        check_runtime(root)
        root.rename(destination)


def install_runtime(folder, meta, destination):
    extract_runtime(folder, meta, destination)
    if meta['identity'] == 'runner':
        return
    # Venv entry points contain absolute paths. Build in final location. A
    # failed install has no ready receipt and is never activated automatically.
    venv = destination / 'harbor'
    run(sys.executable, '-I', '-m', 'venv', '--without-pip', venv)
    python = venv / 'bin/python'
    pip('--python', python, 'install', '--no-index', '--find-links', folder / 'wheels',
        '--only-binary=:all:', '--require-hashes', '-r', destination / REQUIREMENTS)
    pip('--python', python, 'check')
    with tempfile.TemporaryDirectory(dir=destination) as scratch:
        run(destination / 'node/bin/node', '--input-type=module', '-e',
            "import {verifyHarbor} from './apps/control-plane/workbench-execution/harbor.ts';"
            "await verifyHarbor(process.argv[1],process.argv[2]);", python, scratch, cwd=destination)

def install(folder, meta, destination):
    install_runtime(folder, meta, destination)
    for name, image in meta['images'].items():
        run('docker', 'image', 'load', '-i', folder / (name + '.tar'))
        verify_image(image)
    # Services run under dynamic Unix identities. Only source and dependencies
    # are public to them. Installation credentials live outside the release.
    for path in destination.rglob('*'):
        if not path.is_symlink():
            path.chmod(0o755 if path.is_dir() or path.stat().st_mode & 0o111 else 0o644)
    (destination / 'release.json').write_text(json.dumps(meta, indent=2) + '\n')
    destination.chmod(0o755)


def verify_image(image):
    name = next((k for k, source in IMAGES.items() if source == image['source']), None)
    require(name and image['config'] == CONFIGS[name], 'unapproved source')
    # Load may drop both repository names and the multi-platform index.
    # Resolve only compiled pins, never an arbitrary ID from the receipt.
    manifest, index, config = image_ids(name)
    for ref in dict.fromkeys((platform_ref(name), manifest, IMAGES[name], index, config)):
        try:
            raw = image_info(ref)
        except (subprocess.CalledProcessError, ValueError):
            continue
        if raw['Id'] in (manifest, index, config):
            return ref
    raise ValueError('offline image identity missing')


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='action', required=True)
    builder = commands.add_parser('build')
    builder.add_argument('--pnpm', type=Path, required=True)
    builder.add_argument('--identity', choices=['standalone', 'external'], required=True)
    builder.add_argument('--offline', action='store_true')
    builder.add_argument('--wheels', type=Path)
    runner = commands.add_parser('build-runner')
    runner.add_argument('--pnpm', type=Path, required=True)
    runner.add_argument('--offline', action='store_true')
    runner.set_defaults(identity='runner')
    for name in ('verify', 'install'):
        command = commands.add_parser(name)
        command.add_argument('folder', type=Path)
        command.add_argument('sha256')
        if name == 'install':
            command.add_argument('destination', type=Path)
    args = parser.parse_args()
    if args.action == 'verify':
        verify(args.folder.resolve(strict=True), args.sha256)
        print('Verified release files')
        return
    require(sys.platform == 'linux' and platform.machine() == 'x86_64' and sys.version_info[:2] == (3, 12),
            'requires Linux x86_64 with Python 3.12')
    if args.action in ('build', 'build-runner'):
        build(args)
    else:
        folder = args.folder.resolve(strict=True)
        install(folder, verify(folder, args.sha256), args.destination)
        print('Installed and checked offline payload. No services started.')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, tarfile.TarError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc) if isinstance(exc, ValueError) else 'Private distribution operation failed: ' + type(exc).__name__)
