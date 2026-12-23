#!/usr/bin/env bash
# Only the source files listed here enter the offline container. No host state or credentials.
set -euo pipefail
cd "$(dirname "$0")/../.."
image=sha256:eba17fa04b4ac5616496c2ce374a95afb6db6ff52d8bf73bf87dc8c7b8656cad
uid=$(id -u)
gid=$(id -g)
[[ $uid != 0 ]]
mounts=()
for file in scripts/qualification/openclaw-native.mjs packages/adapters/{hermes/adapter.ts,openclaw} \
    deploy/{workbench/openclaw-entrypoint.mjs,qualification/openclaw/entrypoint.mjs}; do
  mounts+=(--mount "type=bind,src=$PWD/$file,dst=/opt/harniqo/$file,readonly")
done
docker run --rm --pull never --platform=linux/amd64 --network=none --read-only --cap-drop=ALL \
  --user "$uid:$gid" --security-opt=no-new-privileges --pids-limit=256 --memory=3g --cpus=2 \
  --tmpfs "/tmp:rw,nosuid,nodev,uid=$uid,gid=$gid,size=384m" \
  --tmpfs "/data:rw,nosuid,nodev,uid=$uid,gid=$gid,size=256m" \
  "${mounts[@]}" --mount "type=bind,src=$PWD/deploy/workbench/openclaw-output,dst=/opt/harniqo/harniqo-output,readonly" \
  --entrypoint=node "$image" /opt/harniqo/scripts/qualification/openclaw-native.mjs
