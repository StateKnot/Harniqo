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
mode=(--pull never --platform=linux/amd64)
args=(/opt/harniqo/scripts/qualification/openclaw-native.mjs)
if [[ $# == 1 && $1 == --mixed ]]; then
  [[ ${HARNIQO_TEST_OC_TOKEN:-} =~ ^[0-9a-f]{64}$ ]]
  [[ ${HARNIQO_TEST_OC_RUN:-} =~ ^[0-9a-f]{32}$ ]]
  # Keep the exited container until the controller reads the exit state and
  # the caller checks inference count. The caller removes this exact ID.
  mode+=(--detach --env HARNIQO_TEST_OC_TOKEN --label "org.harniqo.mixed=$HARNIQO_TEST_OC_RUN")
  args+=(--mixed)
  # Some Docker stores index by configuration digest, others by manifest.
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    for registry in ghcr.io/openclaw/openclaw docker.io/openclaw/openclaw; do
      ref="$registry@$image"
      if docker pull --platform linux/amd64 "$ref" >&2; then
        id=$(docker image inspect --format '{{.Id}}' "$ref")
        [[ $id == "$image" || $id == sha256:27b4542156d3701cbfd013c538ec2548545973c13cc714144350ae80125d425c ]]
        image="$ref"
        break
      fi
    done
  fi
elif [[ $# != 0 ]]; then
  exit 2
else
  mode+=(--rm)
fi
docker run "${mode[@]}" --network=none --read-only --cap-drop=ALL \
  --user "$uid:$gid" --security-opt=no-new-privileges --pids-limit=256 --memory=3g --cpus=2 \
  --tmpfs "/tmp:rw,nosuid,nodev,uid=$uid,gid=$gid,size=384m" \
  --tmpfs "/data:rw,nosuid,nodev,uid=$uid,gid=$gid,size=256m" \
  "${mounts[@]}" --mount "type=bind,src=$PWD/deploy/workbench/openclaw-output,dst=/opt/harniqo/harniqo-output,readonly" \
  --entrypoint=node "$image" "${args[@]}"
