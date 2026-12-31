#!/usr/bin/env bash
set -euo pipefail
umask 077
# CI filters stdout to approved receipts. Report only the failing location and
# status, never the command, environment, or connection details.
trap 'printf "Session check failed at line %d (exit %d)\n" "$LINENO" "$?" >&2' ERR
cd "$(dirname -- "${BASH_SOURCE[0]}")/../.."
apps/desktop/node_modules/.bin/tsc -p apps/desktop/tsconfig.test.json
export HARNIQO_TEST_EXTERNAL_FILES=0
unset HARNIQO_TEST_RECEIPT_APP HARNIQO_TEST_RECEIPT_MODE
case "$*" in
  '') export HARNIQO_TEST_EXTERNAL_SESSION=0 ;;
  --external) export HARNIQO_TEST_EXTERNAL_SESSION=1 ;;
  --external-files) export HARNIQO_TEST_EXTERNAL_SESSION=1 HARNIQO_TEST_EXTERNAL_FILES=1 ;;
  --installed-receipt\ /*|--installed-lookup\ /*|--installed-version\ /*|--installed-dataset\ /*|--installed-matrix\ /*)
    [[ $# == 2 && -x "$2" && -f "$2" ]] || exit 2
    export HARNIQO_TEST_EXTERNAL_SESSION=1 HARNIQO_TEST_RECEIPT_APP="$2" HARNIQO_TEST_RECEIPT_MODE="$1"
    ;;
  *) echo 'Usage: qualify-session.sh [--external|--external-files|--installed-receipt /absolute/executable|--installed-lookup /absolute/executable|--installed-version /absolute/executable|--installed-dataset /absolute/executable|--installed-matrix /absolute/executable]' >&2; exit 2 ;;
esac
image=postgres@sha256:639ab7ceb90e13123085b741fb31ef493fba25463002f6da665352e7b534b652
work="$(mktemp -d)"
work="$(cd "$work" && pwd -P)"
db=
cleanup() {
  if [[ -n "$db" ]]; then docker stop -t 5 "$db" >/dev/null || true; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
export POSTGRES_USER=postgres POSTGRES_DB=harniqo_session_test
if [[ "$HARNIQO_TEST_EXTERNAL_SESSION" == 1 ]]; then
  export POSTGRES_USER=harniqo_admin POSTGRES_DB=harniqo
  export HARNIQO_TEST_SITE="$work/site"
  python3 -I deploy/workbench/prepare.py --directory "$HARNIQO_TEST_SITE" --database-port 10083 --database-image "$image"
  POSTGRES_PASSWORD="$(cat "$HARNIQO_TEST_SITE/admin.password")"
else
  POSTGRES_PASSWORD="$(openssl rand -hex 24)"
fi
export POSTGRES_PASSWORD
db="$(docker run -d --rm --tmpfs /var/lib/postgresql/data:rw,nosuid,size=512m \
  -e POSTGRES_USER -e POSTGRES_DB -e POSTGRES_PASSWORD -p 127.0.0.1:10083:5432 "$image")"
export HARNIQO_TEST_SESSION_PASSWORD="$POSTGRES_PASSWORD"
unset POSTGRES_PASSWORD
ready() { docker exec "$db" pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" >/dev/null; }
for _ in {1..35}; do
  if ready; then break; fi
  sleep 1
done
ready
docker exec "$db" postgres -V
if [[ -n "${HARNIQO_TEST_RECEIPT_APP:-}" ]]; then echo "Installed session database ready" >&2; fi
HARNIQO_TEST_SHORT_SESSION=1 bash deploy/identity/qualify-keycloak.sh bash -ec '
  export NODE_EXTRA_CA_CERTS="$HARNIQO_TEST_CA"
  if [[ "$HARNIQO_TEST_EXTERNAL_SESSION" == 1 ]]; then
    exec python3 -B deploy/identity/external-site.py
  fi
  exec node apps/control-plane/workbench-access/qualify-session.mjs
'
