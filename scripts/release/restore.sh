#!/bin/sh
# Run only on a source archive from a trusted release, after authenticating its digest.
set -eu
if [ "$#" -ne 3 ]; then
    echo 'usage: sh restore.sh COMMIT SHA256 ARCHIVE' >&2
    exit 2
fi
commit=$1
digest=$2
archive=$3
case "$commit$digest" in *[!a-f0-9]*) exit 2 ;; esac
[ "${#commit}" -eq 40 ] && [ "${#digest}" -eq 64 ] || exit 2
[ "$(shasum -a 256 < "$archive" | cut -d ' ' -f 1)" = "$digest" ] || {
    echo 'source digest mismatch' >&2
    exit 1
}
umask 022
mkdir "Harniqo-$commit"
tar -xzf "$archive" -C "Harniqo-$commit"
cd "Harniqo-$commit/Harniqo"
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
git init -q --template= --object-format=sha1
[ "$(git hash-object -w -t commit ../Harniqo.commit)" = "$commit" ]
printf '%s\n' "$commit" > .git/shallow
git add -f -- .
[ "$(git write-tree)" = "$(git cat-file commit "$commit" | sed -n '1s/^tree //p')" ] || {
    echo 'source tree mismatch' >&2
    exit 1
}
git update-ref --no-deref HEAD "$commit"
git fsck --strict --no-dangling
[ -z "$(git status --porcelain)" ]
git rev-parse HEAD HEAD^{tree}
