#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname -- "${BASH_SOURCE[0]}")/../.."
apps/desktop/node_modules/.bin/tsc -p apps/desktop/tsconfig.test.json
POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_PASSWORD
db="$(docker run -d --rm --tmpfs /var/lib/postgresql/data:rw,nosuid,size=512m \
  -e POSTGRES_DB=harniqo_session_test -e POSTGRES_PASSWORD -p 127.0.0.1:10083:5432 \
  postgres@sha256:639ab7ceb90e13123085b741fb31ef493fba25463002f6da665352e7b534b652)"
trap 'docker stop -t 5 "$db" >/dev/null' EXIT
export HARNIQO_TEST_SESSION_PASSWORD="$POSTGRES_PASSWORD"
unset POSTGRES_PASSWORD
for _ in {1..35}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres -d harniqo_session_test >/dev/null; then break; fi
  sleep 1
done
docker exec "$db" pg_isready -h 127.0.0.1 -U postgres -d harniqo_session_test >/dev/null
docker exec "$db" postgres -V
HARNIQO_TEST_SHORT_SESSION=1 bash deploy/identity/qualify-keycloak.sh bash -c '
  export NODE_EXTRA_CA_CERTS="$HARNIQO_TEST_CA"
  exec node apps/control-plane/workbench-access/qualify-session.mjs
'
