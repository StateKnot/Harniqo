"""Inventory a verified Harniqo offline bundle without installing or importing its contents."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tarfile
import zipfile
from email.parser import BytesParser
from email.policy import default

sys.path.insert(0, str(Path(__file__).resolve().parent))
import bundle
import image_materials

PACKAGE = re.compile(r'runtime/node_modules/\.pnpm/[^/]+/node_modules/((?:@[^/]+/)?[^/]+)/package\.json')
TEXT = re.compile(r'(?i)^(?:licen[cs]e|notice|copying|copyright)(?:[._-].*)?$')
MAX_TEXT = 8 * 1024 * 1024
SUPPLEMENTS = Path(__file__).with_name('notices')
INDEX = json.loads((SUPPLEMENTS / 'index.json').read_bytes())


def sha(data):
    return hashlib.sha256(data).hexdigest()


def canonical(name):
    return re.sub(r'[-_.]+', '-', name).lower()


def text(data):
    if not data.strip() or b'\0' in data:
        raise ValueError('invalid notice text')
    return data.decode('utf-8-sig')


def registry(lock):
    if not lock.startswith("lockfileVersion: '9.0'") or '\npackages:\n' not in lock:
        raise ValueError('unexpected pnpm lock format')
    entries = lock.split('\npackages:\n')[1].split('\nsnapshots:\n')[0]
    hashes = {}
    for key, encoded in re.findall(r"^  '?([^'\s]+)'?:\n    resolution: \{integrity: sha512-([\w+/=]+)\}$",
                                   entries, re.M):
        value = base64.b64decode(encoded, validate=True)
        if key in hashes or len(value) != 64:
            raise ValueError('invalid npm resolution')
        hashes[key] = value.hex()
    return hashes


def wheel_lock(lock):
    hashes = {}
    for line in lock.replace('\\\n', ' ').splitlines():
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        match = re.fullmatch(r'([\w.-]+)==([\w.+!-]+)((?:\s+--hash=sha256:[a-f0-9]{64})+)', line)
        if not match:
            raise ValueError('unexpected wheel lock format')
        name, version, resolutions = match.groups()
        key = (canonical(name), version)
        if key in hashes:
            raise ValueError('duplicate wheel resolution')
        hashes[key] = set(re.findall(r'sha256:([a-f0-9]{64})', resolutions))
    return hashes


def readme_license(readme):
    # Preserve the complete text only when the README includes the MIT grant
    # and disclaimer. A link or SPDX identifier alone is recorded for review.
    heading = re.search(r'(?im)^#{1,6}\s+licen[cs]e\s*$', readme)
    if heading:
        section = re.split(r'(?m)^#{1,6}\s', readme[heading.end():], maxsplit=1)[0].strip()
        flat = ' '.join(section.lower().split())
        if all(term in flat for term in ('copyright', 'permission is hereby granted',
                                         'the software is provided', 'dealings in the software')):
            return section
    return ''


def component(ref, name, version, license_name, files, review, notices, kind='library', *, digest=None):
    record = {'type': kind, 'bom-ref': ref, 'name': name, 'version': version}
    if ref.startswith('pkg:'):
        record['purl'] = ref
    supplement = INDEX.get(ref)
    if supplement and supplement['digest'] == digest:
        # The digest is for the registry resolution (npm) or the actual wheel.
        declared = supplement['license']
        if license_name and len(license_name) <= 100 and license_name != declared:
            raise ValueError('conflicting license declaration for ' + ref)
        license_name = declared
        record['properties'] = [{'name': 'harniqo:license-source', 'value': supplement['source']}]
        if extra := supplement.get('notice'):
            raw = (SUPPLEMENTS / extra['file']).read_bytes()
            if sha(raw) != extra['sha256']:
                raise ValueError('incorrect supplemental license for ' + ref)
            files = {**files, 'LICENSE from ' + extra['url']: text(raw)}
            record['properties'].append({'name': 'harniqo:supplement-sha256', 'value': extra['sha256']})
    if isinstance(license_name, str) and re.fullmatch(r'[a-zA-Z0-9 ().+/-]{1,100}', license_name):
        record['licenses'] = [{'license': {'name': license_name}}]
    else:
        review.append([ref, 'inspect-license-metadata'])
    if not any(re.match(r'(?i)^(?:licen[cs]e|copying|readme)', Path(f).name) or f.startswith('LICENSE from ') for f in files):
        review.append([ref, 'missing-license-text'])
    if files:
        parts = [f'===== {ref} =====']
        for filename, content in sorted(files.items()):
            parts.extend([filename, content])
        section = '\n'.join(parts) + '\n'
        notices.append(section)
        record.setdefault('properties', []).append({'name': 'harniqo:notice-sha256', 'value': sha(section.encode())})
    return record


NATIVE_SUFFIX = re.compile(r'(?i)\.(?:so(?:\.\d+)*|node|pyd|dylib|dll|exe)$')
NATIVE_ROOT = re.compile(r'(runtime/node|runtime/node_modules/\.pnpm/[^/]+/node_modules/(?:@[^/]+/)?[^/]+)/(.+)')


def native_file(stream, name, size, records):
    # Never load a shared library or run a binary from a distribution.
    head = stream.read(4)
    if head != b'\x7fELF' and not NATIVE_SUFFIX.search(name):
        return
    if (name in records or name.startswith('/') or '\\' in name or '..' in name.split('/') or
            not name.isprintable() or size > 512 * 1024**2):
        raise ValueError('invalid native member')
    digest = hashlib.sha256(head)
    actual = len(head)
    while chunk := stream.read(1024 * 1024):
        actual += len(chunk)
        digest.update(chunk)
    if actual != size:
        raise ValueError('truncated native member')
    records[name] = digest.hexdigest()


def attach_native(owner, records, review):
    if not records:
        return
    ref = owner['bom-ref']
    if 'components' not in owner:
        review.append([ref, 'inspect-native-dependencies'])
        owner['components'] = []
    # Multiple physical pnpm installations may contain the same native file.
    # Only combine copies with matching relative name and digest.
    for name, digest in sorted(records.items()):
        entry = {'type': 'file', 'name': name, 'hashes': [{'alg': 'SHA-256', 'content': digest}]}
        if entry not in owner['components']:
            owner['components'].append(entry)


def npm_materials(runtime, meta, review, notices):
    # Inspect regular members in a single pass. pnpm aliases are represented by
    # their physical packages, not additional components for every symlink.
    groups, native = {}, {}
    required = {'runtime/LICENSE', 'runtime/node/LICENSE', 'runtime/pnpm-lock.yaml',
                'runtime/' + bundle.REQUIREMENTS}
    inputs = {}
    with tarfile.open(runtime, mode='r|gz') as archive:
        for member in archive:
            if not member.isfile():
                continue
            parent, _, filename = member.name.rpartition('/')
            if member.name in required:
                target, key = inputs, member.name
            elif PACKAGE.fullmatch(parent + '/package.json') and (
                    filename == 'package.json' or TEXT.fullmatch(filename) or filename.lower().startswith('readme')):
                target, key = groups.setdefault(parent, {}), filename
            else:
                with archive.extractfile(member) as stream:
                    native_file(stream, member.name, member.size, native)
                continue
            if key in target or member.size > MAX_TEXT:
                raise ValueError('duplicate or oversized package metadata')
            target[key] = archive.extractfile(member).read()
    if set(inputs) != required or not groups:
        raise ValueError('missing runtime files')
    lock = inputs['runtime/pnpm-lock.yaml']
    requirements = inputs['runtime/' + bundle.REQUIREMENTS]
    if sha(lock) != meta['pnpm_lock'] or sha(requirements) != meta['harbor_lock']:
        raise ValueError('runtime locks do not match release')
    hashes = registry(text(lock))
    notices.append(text(inputs['runtime/LICENSE']))
    node = component('node-linux-x64', 'Node.js', bundle.NODE.split('-')[1][1:], 'MIT',
                     {'LICENSE': text(inputs['runtime/node/LICENSE'])}, review, notices, 'framework')
    node['externalReferences'] = [{'type': 'distribution',
        'url': 'https://nodejs.org/dist/' + bundle.NODE.split('-')[1] + '/' + bundle.NODE + '.tar.xz',
        'hashes': [{'alg': 'SHA-256', 'content': bundle.NODE_SHA}]}]
    by_folder = {}
    for name, digest in native.items():
        match = NATIVE_ROOT.fullmatch(name)
        if not match or (match[1] != 'runtime/node' and match[1] not in groups):
            raise ValueError('unattributed native runtime file')
        by_folder.setdefault(match[1], {})[match[2]] = digest
    attach_native(node, by_folder.get('runtime/node'), review)
    components = [node]
    seen = {}
    for folder, files in sorted(groups.items()):
        pkg = json.loads(files['package.json'])
        name, version = pkg['name'], pkg['version']
        key = name + '@' + version
        if PACKAGE.fullmatch(folder + '/package.json')[1] != name or key not in hashes:
            raise ValueError('unlocked npm package ' + key)
        texts = {f: text(content) for f, content in files.items() if TEXT.fullmatch(f)}
        if not any(f.lower().startswith(('license', 'licence', 'copying')) for f in texts):
            for f, data in files.items():
                if f.lower().startswith('readme') and (section := readme_license(text(data))):
                    texts['README license section'] = section
                    break
        signature = (pkg.get('license'), texts)
        if key in seen:
            previous, owner = seen[key]
            if signature != previous:
                raise ValueError('conflicting notices for ' + key)
            attach_native(owner, by_folder.get(folder), review)
            continue
        item = component('pkg:npm/' + key.replace('@', '%40', 1) if name.startswith('@') else 'pkg:npm/' + key,
                         name, version, pkg.get('license'), texts, review, notices, digest=hashes[key])
        seen[key] = (signature, item)
        attach_native(item, by_folder.get(folder), review)
        item['externalReferences'] = [{'type': 'distribution',
            'url': f'https://registry.npmjs.org/{name}/-/{name.split("/")[-1]}-{version}.tgz',
            'hashes': [{'alg': 'SHA-512', 'content': hashes[key]}]}]
        components.append(item)
    return components, wheel_lock(text(requirements))


def wheel_materials(folder, meta, locks, review, notices):
    components = []
    seen = set()
    for filename, checksum in sorted(meta['files'].items()):
        if not filename.startswith('wheels/'):
            continue
        with zipfile.ZipFile(folder / filename) as archive:
            files, native = {}, {}
            metadata = None
            for entry in archive.infolist():
                if entry.is_dir():
                    continue
                name = entry.filename
                header = re.fullmatch(r'[^/]+\.dist-info/METADATA', name)
                if not header and not TEXT.fullmatch(Path(name).name) and '.dist-info/licenses/' not in name:
                    with archive.open(entry) as stream:
                        native_file(stream, name, entry.file_size, native)
                    continue
                if entry.file_size > MAX_TEXT or name in files or (header and metadata is not None):
                    raise ValueError('duplicate or oversized wheel metadata')
                raw = archive.read(entry)
                if header:
                    metadata = BytesParser(policy=default).parsebytes(raw)
                else:
                    files[name] = text(raw)
            if metadata is None:
                raise ValueError('missing wheel metadata')
            name, version = canonical(metadata['Name']), metadata['Version']
            if (name, version) in seen or checksum not in locks.get((name, version), set()):
                raise ValueError('unlocked or duplicate wheel ' + filename)
            seen.add((name, version))
            license_name = metadata.get('License-Expression') or metadata.get('License')
            if license_name and len(license_name) > 100:
                files['LICENSE from METADATA'] = str(license_name)
            item = component(f'pkg:pypi/{name}@{version}', name, version, license_name, files, review, notices,
                             digest=checksum)
            attach_native(item, native, review)
            item['hashes'] = [{'alg': 'SHA-256', 'content': checksum}]
            item['properties'] = item.get('properties', []) + [{'name': 'harniqo:wheel', 'value': Path(filename).name}]
            components.append(item)
    if meta['identity'] != 'runner' and seen != set(locks):
        raise ValueError('wheel set differs from pinned runtime')
    return components


def inventory(folder, expected, output, syft=None):
    meta = bundle.verify(folder, expected)
    notices, review = [], []
    components, locks = npm_materials(folder / 'runtime.tar.gz', meta, review, notices)
    components.extend(wheel_materials(folder, meta, locks, review, notices))
    layer_reports, packages, dependencies = {}, [], []
    for name, image in sorted(meta['images'].items()):
        source, version = image['source'].split('@')
        ref = 'image-' + name
        components.append({'type': 'container', 'bom-ref': ref, 'name': source, 'version': version,
                           'hashes': [{'alg': 'SHA-256', 'content': meta['files'][name + '.tar']}],
                           'properties': [{'name': 'harniqo:config', 'value': image['config']}]})
        if syft:
            items, layer_reports[ref] = image_materials.inspect(syft, folder / (name + '.tar'), ref, image['config'])
            packages.extend(items)
            dependencies.append({'ref': ref, 'dependsOn': [item['bom-ref'] for item in items]})
            review.append([ref, 'inspect-package-licenses-notices-and-source'])
        else:
            review.append([ref, 'inspect-layers-and-notices'])
    materials = '\n'.join(notices).encode()
    app = {'type': 'application', 'bom-ref': 'harniqo', 'name': 'Harniqo ' + meta['identity'],
           'version': meta['revision'], 'licenses': [{'license': {'id': 'MIT'}}],
           'properties': [{'name': 'harniqo:' + key, 'value': value} for key, value in (
               ('release-sha256', expected), ('runtime-sha256', meta['files']['runtime.tar.gz']),
               ('notice-sha256', sha(materials)), ('pnpm-lock-sha256', meta['pnpm_lock']),
               ('wheel-lock-sha256', meta['harbor_lock']))]}
    bom = dict(bomFormat='CycloneDX', specVersion='1.6', version=1, metadata={'component': app},
               components=components + packages,
               dependencies=[{'ref': 'harniqo', 'dependsOn': [c['bom-ref'] for c in components]}, *dependencies])
    summary = dict(release=expected, revision=meta['revision'], identity=meta['identity'], components=len(components) + len(packages),
                   native_files=sum(len(item.get('components', [])) for item in components),
                   review=review, images=layer_reports, approved_for_distribution=False,
                   scope='runtime-and-image-packages' if layer_reports else 'runtime-and-image-archives')
    output.mkdir(mode=0o700)
    (output / 'NOTICE.txt').write_bytes(materials)
    for filename, data in [('sbom.cdx.json', bom), ('review.json', summary)]:
        (output / filename).write_text(json.dumps(data, indent=2, sort_keys=True) + '\n')
    return summary


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder', type=Path)
    parser.add_argument('expected', help='independently approved release.json SHA-256')
    parser.add_argument('output', type=Path)
    parser.add_argument('--syft', type=Path, help='pinned Linux amd64 executable for all image layers')
    args = parser.parse_args()
    os.umask(0o077)
    if args.output.resolve().is_relative_to(args.folder.resolve()):
        parser.error('write the report outside the verified release')
    result = inventory(args.folder, args.expected, args.output, args.syft)
    print(json.dumps(dict(components=result['components'], review_items=len(result['review']),
                          approved_for_distribution=False)))
