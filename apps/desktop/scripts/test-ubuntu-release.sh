#!/bin/bash
# Default qualification never installs anything. Only the hosted CI job opts in.
set -euo pipefail
test "$(id -u)" != 0
if [ "$#" -gt 0 ]; then
    test "$#" = 1
    test "$1" = --hosted-install
    test "${GITHUB_ACTIONS:-}" = true
    test "${HARNIQO_RUNNER_ENVIRONMENT:-}" = github-hosted
fi
df -k .
cd "$(dirname "$0")/.."
work=$(mktemp -d)
export GNUPGHOME="$work/keys" LC_ALL=C
mkdir -m 700 "$GNUPGHOME"
cleanup() {
    gpgconf --kill gpg-agent || true
    rm -rf -- "$work"
}
trap cleanup EXIT
gpg --batch --passphrase '' --quick-generate-key 'Harniqo packaging test <test@example.invalid>' ed25519 sign 1d
key=$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1=="fpr" {print $10;exit}')
repo="$work/repo"
python3 -B scripts/ubuntu-release.py --key "$key" --email test@example.invalid --revision 1 --output "$repo" | tee "$work/build.log"
cd "$work"
deb=$(basename "$repo"/*.deb)
version=$(dpkg-deb -f "$repo/$deb" Version)
dpkg-deb -x "$repo/$deb" extracted
dpkg-deb -e "$repo/$deb" control
sh -n control/postinst
sh -n control/postrm
# The builder owns the extracted directory, so -x alone misses owner-only access.
test "$(stat -c %a extracted/opt/harniqo-desktop)" = 755
test "$(stat -c %a extracted/opt/harniqo-desktop/Harniqo)" = 755
test -s extracted/opt/harniqo-desktop/resources/app.asar
for name in LICENSE LICENSES.chromium.html; do
    cmp "$repo/$name" "extracted/opt/harniqo-desktop/$name"
done
for name in NOTICE.txt sbom.cdx.json; do
    cmp "$repo/$name" "extracted/opt/harniqo-desktop/resources/$name"
done
test -z "$(find extracted -perm /6000 -print)"
desktop-file-validate extracted/usr/share/applications/org.harniqo.desktop.desktop
echo "deb payload, launcher and maintainer scripts checked"
mkdir -p lists/partial cache/archives/partial empty
touch status
export APT_CONFIG="$work/config"
cat >config <<EOF
Dir::Etc::Parts "$work/empty";
Dir::Etc::Main "/dev/null";
Dir::Etc::SourceList "$work/sources.list";
Dir::Etc::SourceParts "$work/empty";
Dir::State "$work";
Dir::State::status "$work/status";
Dir::Cache "$work/cache";
Dir::Log "$work";
Acquire::Languages "none";
EOF
cp "$repo/harniqo.gpg" approved.gpg
echo "deb [arch=amd64 signed-by=$work/approved.gpg] file:$repo ./" >sources.list
apt-get -o APT::Update::Error-Mode=any update
apt-cache policy harniqo-desktop | grep -F "Candidate: $version"
mkdir downloads
(cd downloads && apt-get download "harniqo-desktop=$version")
cmp "$repo/$deb" "downloads/$deb"
echo "signed APT index and exact package download OK"
if [ "${1:-}" = --hosted-install ]; then
    tail -1 build.log >release.json
    bash "$GITHUB_WORKSPACE/scripts/ci/ubuntu-install.sh" "$work/downloads/$deb" "$work/release.json"
fi
mkdir corrupt
printf x >>"$repo/$deb"
if (cd corrupt && apt-get download "harniqo-desktop=$version") >deb-error 2>&1; then
    echo "accepted a changed package" >&2
    exit 1
fi
grep -Ei 'Hash Sum mismatch|unexpected size' deb-error
sed -i 's/^Origin: Harniqo/Origin: Other/' "$repo/InRelease"
if apt-get -o APT::Update::Error-Mode=any update >index-error 2>&1; then
    echo "accepted a changed InRelease" >&2
    exit 1
fi
grep -E 'BADSIG|invalid signature|signatures were invalid' index-error
echo "modified deb and modified InRelease both rejected"
