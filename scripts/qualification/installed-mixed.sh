#!/usr/bin/env bash
# Run on a disposable Ubuntu host immediately after installing the test DEB.
set -euo pipefail
umask 077
[[ $# == 4 && $(uname -sm) == 'Linux x86_64' && $(id -u) != 0 ]]
[[ -x $1 && -f $2 && -f $3 && $4 == /* && ! -e $4 && -x ${HARNIQO_TEST_CHROME:?} ]]
export HARNIQO_TEST_MIXED_APP="$1" HARNIQO_TEST_MIXED_INSTALLER="$2"
export HARNIQO_TEST_MIXED_RELEASE="$3" HARNIQO_TEST_MIXED_RESULT="$4"
export HARNIQO_TEST_EXTERNAL_SESSION=1
cd "$(dirname "$0")/../.."
df -h .
work=$(mktemp -d)
db=''
gateway=''
cleanup() {
  if [[ $gateway =~ ^[a-f0-9]{64}$ ]]; then
    docker stop -t 3 "$gateway" >/dev/null || true
    docker rm "$gateway" >/dev/null || true
  fi
  if [[ $db =~ ^[a-f0-9]{64}$ ]]; then docker stop -t 3 "$db" >/dev/null || true; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'printf "Installed mixed check failed at line %d (exit %d)\n" "$LINENO" "$?" >&2' ERR

install_wheels() {
  python3.12 -m venv "$work/$1"
  "$work/$1/bin/python" -m pip install --disable-pip-version-check --quiet --only-binary=:all: --require-hashes -r "$2"
  "$work/$1/bin/python" -m pip check
}
install_wheels harbor apps/runner/evaluation/requirements.lock
install_wheels langgraph deploy/workbench/sdk/langgraph-linux-x64.lock
export HARNIQO_TEST_HARBOR_PYTHON="$work/harbor/bin/python" HARNIQO_TEST_LANGGRAPH_BIN="$work/langgraph/bin"
export HARNIQO_TEST_OPENSSL HARNIQO_TEST_OC_TOKEN POSTGRES_PASSWORD POSTGRES_DB=harniqo_workbench_route_test
HARNIQO_TEST_OPENSSL=$(command -v openssl)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
db=$(docker run -d --rm --tmpfs /var/lib/postgresql/data:rw,nosuid,size=768m \
  -e POSTGRES_DB -e POSTGRES_PASSWORD -p 127.0.0.1:10088:5432 \
  postgres@sha256:639ab7ceb90e13123085b741fb31ef493fba25463002f6da665352e7b534b652)
export HARNIQO_TEST_POSTGRES_URL="postgresql://postgres:$POSTGRES_PASSWORD@127.0.0.1:10088/$POSTGRES_DB"
unset POSTGRES_PASSWORD
for i in {1..40}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres -d "$POSTGRES_DB" >/dev/null; then break; fi
  sleep 1
done
docker exec "$db" pg_isready -h 127.0.0.1 -U postgres -d "$POSTGRES_DB"

HARNIQO_TEST_OC_TOKEN=$(openssl rand -hex 32)
export HARNIQO_TEST_OC_RUN
HARNIQO_TEST_OC_RUN=$(openssl rand -hex 16)
gateway=$(bash scripts/qualification/openclaw_native.sh --mixed)
[[ $gateway =~ ^[a-f0-9]{64}$ ]]
export HARNIQO_TEST_OC_CONTAINER="$gateway"
for i in {1..120}; do
  docker logs "$gateway" >"$work/gateway.log" 2>&1
  if grep -qx OPENCLAW_MIXED_READY "$work/gateway.log"; then break; fi
  sleep 1
done
grep -qx OPENCLAW_MIXED_READY "$work/gateway.log"
echo "Starting installed client with isolated OpenClaw and LangGraph"
if ! bash deploy/identity/qualify-keycloak.sh bash -ec '
  export NODE_EXTRA_CA_CERTS="$HARNIQO_TEST_CA"
  exec node --test apps/control-plane/workbench-routes.integration.ts
' >"$work/route.log" 2>&1; then
  # Never upload browser, worker, gateway or identity provider logs.
  grep -Eo '([a-z0-9-]+\.)+(ts|mjs):[0-9]+:[0-9]+|HARNESS_[A-Z_0-9]+|ERR_[A-Z_]+|Identity check failed at line [0-9]+|mixed phase (save|shortage|start|read|audit|offline|connect|offer|accept|trace|followup|reopen)|Audit picker (failed at line [0-9]+|closed (open|save))|mixed trials [a-z_]+/[a-z_]+|mixed gateway stopped' "$work/route.log" | tail -25 >&2 || true
  exit 1
fi
docker logs "$gateway" >"$work/gateway.log" 2>&1
[[ $(grep -cx OPENCLAW_MIXED_INFERENCE "$work/gateway.log") == 1 ]]
test -s "$HARNIQO_TEST_MIXED_RESULT"
echo "Installed client and both model request checks passed"
