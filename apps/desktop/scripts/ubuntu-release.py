"""Build one immutable Ubuntu amd64 APT snapshot. No install, publishing or key generation."""
import argparse
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
import gzip
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import tempfile

APP = Path(__file__).resolve().parents[1]
NAME = 'harniqo-desktop'
PROFILE = """abi <abi/4.0>,
include <tunables/global>
profile harniqo-desktop /opt/harniqo-desktop/Harniqo flags=(unconfined) {
  userns,
  include if exists <local/harniqo-desktop>
}
"""


def check(condition, message):
    if not condition:
        raise ValueError(message)


def command(*argv, cwd=APP):
    return subprocess.check_output(argv, cwd=cwd, text=True).strip()


def put(path, text, mode=0o644):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    path.chmod(mode)


def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def build():
    check(not os.environ.get('HARNIQO_RELEASE_STAGE'), 'unexpected release stage')
    os_info = platform.freedesktop_os_release()
    check(os_info['ID']=='ubuntu' and os_info['VERSION_ID']=='24.04' and
          platform.machine()=='x86_64' and command('dpkg','--print-architecture')=='amd64',
          'requires a native Ubuntu 24.04 amd64 builder')
    check(not command('git','status','--porcelain'), 'use a clean checkout')
    commit = command('git','rev-parse','HEAD')
    for script in ('build','package'):
        subprocess.run(['pnpm',script], cwd=APP, check=True,
                       env={**os.environ,'CI':'true','HARNIQO_SOURCE_SHA':commit})
    info = json.loads((APP/'artifacts/package.json').read_bytes())
    bundle = APP/'artifacts/native/Harniqo-linux-x64'
    check(info['sourceDirty'] is False and info['sourceCommit']==commit
          and info['platform']=='linux' and info['arch']=='x64' and info['appId']=='org.harniqo.desktop'
          and Path(info['appPath'])==bundle and (bundle/'resources/app.asar').is_file()
          and os.access(bundle/'Harniqo',os.X_OK) and not command('git','status','--porcelain'),
          'unexpected native package')
    check(re.fullmatch(r'(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}',info['version']), 'expected numeric release version')
    return bundle,info


def package(root, repo, bundle, info, revision, email):
    version = f"{info['version']}-{revision}"
    target = root/'opt'/NAME
    shutil.copytree(bundle,target,symlinks=True)
    # copytree preserves the packager's private root mode. rglob only visits children.
    target.chmod(0o755)
    for filename, field in [('NOTICE.txt', 'noticeSha256'), ('sbom.cdx.json', 'sbomSha256')]:
        check(sha(target/'resources'/filename) == info[field], 'unexpected distribution document')
    for file in target.rglob('*'):
        check(not file.is_symlink() and (file.is_file() or file.is_dir()), 'unexpected bundle entry')
        file.chmod(0o755 if file.is_dir() or file.stat().st_mode & 0o111 else 0o644)
    put(root/'usr/share/applications/org.harniqo.desktop.desktop',"""[Desktop Entry]
Type=Application
Name=Harniqo
Exec=/opt/harniqo-desktop/Harniqo
Icon=harniqo-desktop
Terminal=false
Categories=Development;Utility;
StartupNotify=true
""")
    command('desktop-file-validate',root/'usr/share/applications/org.harniqo.desktop.desktop')
    put(root/'usr/share/icons/hicolor/scalable/apps/harniqo-desktop.svg',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
        '<rect width="64" height="64" rx="15" fill="#1f3a37"/>'
        '<path fill="white" d="M16 15h8v13h16V15h8v34h-8V36H24v13h-8z"/></svg>\n')
    # Ubuntu restricts user namespaces. Scope the exception to the root-owned
    # packaged executable, never install a setuid helper or disable sandboxing.
    profile = root/'etc/apparmor.d'/NAME
    put(profile,PROFILE)
    command('apparmor_parser','-Q','-K',profile)
    put(root/'DEBIAN/conffiles','/etc/apparmor.d/harniqo-desktop\n')
    put(root/'DEBIAN/postinst',"""#!/bin/sh
set -e
if [ "$1" = configure ] && [ -r /etc/apparmor.d/harniqo-desktop ] && aa-enabled -q; then
    apparmor_parser -r /etc/apparmor.d/harniqo-desktop
fi
""",0o755)
    put(root/'DEBIAN/postrm',"""#!/bin/sh
set -e
if [ "$1" = remove ] && [ -r /etc/apparmor.d/harniqo-desktop ] && aa-enabled -q; then
    apparmor_parser -R /etc/apparmor.d/harniqo-desktop
fi
""",0o755)
    shutil.copyfile(APP.parents[1]/'LICENSE',target/'LICENSE.harniqo')
    put(root/'DEBIAN/control',f"""Package: {NAME}
Version: {version}
Architecture: amd64
Maintainer: Harniqo contributors <{email}>
Section: utils
Priority: optional
Installed-Size: {command('du','-sk',root).split()[0]}
Depends: apparmor, libasound2t64, libatk-bridge2.0-0t64, libatk1.0-0t64, libc6, libcairo2, libcups2t64, libdbus-1-3, libdrm2, libexpat1, libgbm1, libglib2.0-0t64, libgtk-3-0t64, libnspr4, libnss3, libpango-1.0-0, libx11-6, libxcb1, libxcomposite1, libxdamage1, libxext6, libxfixes3, libxkbcommon0, libxrandr2, xdg-utils
Recommends: libsecret-1-0
X-Harniqo-Commit: {info['sourceCommit']}
X-Harniqo-Inputs: {info['sourceInputHash']}
Description: Desktop client for managing Harniqo agent deployments
""")
    deb = repo/f'{NAME}_{version}_amd64.deb'
    subprocess.run(['dpkg-deb','--root-owner-group','-Zxz','-z3','--threads-max=2','--build',root,deb],check=True)
    check(command('dpkg-deb','--field',deb,'Version')==version,'package version mismatch')
    unpacked = root.parent/'expanded'
    command('dpkg-deb','--extract',deb,unpacked)
    resources = unpacked/'opt'/NAME/'resources'
    check(sha(resources/'app.asar') == sha(bundle/'resources/app.asar'), 'application payload changed')
    command('node','scripts/distribution.mjs',resources,APP/'artifacts/package.json',repo)
    return deb


def sign(repo, key):
    packages = command('apt-ftparchive','packages','.',cwd=repo)+'\n'
    check(packages.count('Package: '+NAME+'\n')==1 and 'SHA256: '+sha(next(repo.glob('*.deb'))) in packages,
          'unexpected package index')
    put(repo/'Packages',packages)
    (repo/'Packages.gz').write_bytes(gzip.compress(packages.encode(),mtime=0))
    expires = format_datetime(datetime.now(timezone.utc)+timedelta(days=14),usegmt=True)
    release = command('apt-ftparchive','release','.',cwd=repo)
    put(repo/'Release',f'Origin: Harniqo\nLabel: Harniqo\nArchitectures: amd64\nValid-Until: {expires}\n'+release+'\n')
    subprocess.run(['gpg','--batch','--local-user',key,'--digest-algo','SHA256','--output',
                    repo/'InRelease','--clearsign',repo/'Release'],check=True)
    with (repo/'harniqo.gpg').open('xb') as out:
        subprocess.run(['gpg','--batch','--export-options','export-minimal','--export',key],stdout=out,check=True)
    command('gpgv','--keyring',repo/'harniqo.gpg',repo/'InRelease')


if __name__=='__main__':
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--key',required=True,help='approved primary OpenPGP fingerprint')
    cli.add_argument('--email',required=True,help='maintainer contact for the package')
    cli.add_argument('--revision',required=True,type=int)
    cli.add_argument('--output',required=True,type=Path)
    args=cli.parse_args()
    check(re.fullmatch('[0-9A-F]{40}',args.key) and args.revision>0,'invalid fingerprint or revision')
    check(re.fullmatch(r'[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+',args.email),'invalid maintainer contact')
    out=args.output.absolute()
    check(not out.exists() and not out.is_symlink(),'choose a new snapshot directory')
    os.umask(0o022)
    bundle,info=build()
    with tempfile.TemporaryDirectory(dir=out.parent) as folder:
        repo=Path(folder)/'repository'
        repo.mkdir()
        deb=package(Path(folder)/'root',repo,bundle,info,args.revision,args.email)
        sign(repo,args.key)
        result = dict(package=deb.name,sha256=sha(deb),commit=info['sourceCommit'],
                      fingerprint=args.key,inReleaseSha256=sha(repo/'InRelease'))
        result.update({field: info[field] for field in (
            'appId', 'appName', 'version', 'sourceCommit', 'sourceDirty', 'sourceInputHash', 'platform', 'arch', 'sbomSha256', 'noticeSha256')})
        result.update(packageFormat='deb', asarSha256=sha(bundle/'resources/app.asar'))
        repo.rename(out)
        print(json.dumps(result))
