"""Read verified local Docker archives using the pinned Linux amd64 Syft binary."""
import base64
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile

SYFT_SHA256 = '13015b73402eaea5fb8eb3d681b8f7e687a1eb430d9a29e98cdb53c5d47affbc'


def inspect(binary, archive, ref, config):
    binary = binary.resolve(strict=True)
    with binary.open('rb') as file:
        if hashlib.file_digest(file, 'sha256').hexdigest() != SYFT_SHA256:
            raise ValueError('unexpected Syft executable')
    # No inherited credentials/config, local package caches, daemon or registry.
    with tempfile.TemporaryDirectory() as directory:
        env = {'HOME': directory, 'TMPDIR': directory, 'SYFT_CHECK_FOR_APP_UPDATE': 'false',
               'SYFT_GOLANG_SEARCH_REMOTE_LICENSES': 'false', 'SYFT_JAVA_USE_NETWORK': 'false',
               'SYFT_GOLANG_USE_PACKAGES_LIB': 'false', 'SYFT_JAVA_USE_MAVEN_LOCAL_REPOSITORY': 'false'}
        subprocess.run([binary, 'scan', 'docker-archive:' + str(archive.resolve(strict=True)),
                        '--scope', 'all-layers', '-o', 'syft-json=packages.json', '-q'],
                       cwd=directory, env=env, check=True, timeout=600)
        return extract(json.loads((Path(directory) / 'packages.json').read_bytes()), ref, config)


def extract(report, ref, config):
    source = report['source']
    meta = source['metadata']
    raw = base64.b64decode(meta['config'], validate=True)
    if (source['type'] != 'image' or meta['imageID'] != config or
            'sha256:' + hashlib.sha256(raw).hexdigest() != config):
        raise ValueError('image config mismatch for ' + ref)
    layers = [layer['digest'] for layer in meta['layers']]
    if not layers or layers != json.loads(raw)['rootfs']['diff_ids']:
        raise ValueError('image layer mismatch for ' + ref)
    packages = report['artifacts']
    if not packages:
        raise ValueError('no packages found for ' + ref)
    # Allowlist fields only. The original Syft report may contain host paths,
    # image environment variables, labels and embedded configuration.
    items = []
    missing = 0
    for package in packages:
        origins = sorted({loc['layerID'] for loc in package['locations'] if loc.get('layerID')})
        if not origins or not set(origins).issubset(layers):
            raise ValueError('unbound package for ' + ref)
        props = [{'name': 'harniqo:layer', 'value': layer} for layer in origins]
        props.append({'name': 'harniqo:package-type', 'value': package['type']})
        item = {'name': package['name'], 'type': 'library', 'properties': props}
        if package.get('version'):
            item['version'] = package['version']
        if re.fullmatch(r'pkg:[^\s]+', package.get('purl') or ''):
            item['purl'] = package['purl']
        names = sorted({entry['value'] for entry in package.get('licenses') or []
                        if re.fullmatch(r'[A-Za-z0-9 ().+/_:-]{1,160}', entry.get('value') or '')})
        if names:
            item['licenses'] = [{'license': {'name': name}} for name in names]
        else:
            missing += 1
        items.append(item)
    items.sort(key=lambda v: json.dumps(v, sort_keys=True))
    for i, item in enumerate(items):
        item['bom-ref'] = f'{ref}-package-{i}'
    return items, {'diff_ids': layers, 'types': dict(Counter(p['type'] for p in packages)),
                   'without_license_metadata': missing, 'syft_sha256': SYFT_SHA256, 'scope': 'all-layers'}
