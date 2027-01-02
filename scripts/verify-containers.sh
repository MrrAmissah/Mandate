#!/usr/bin/env bash
# One disposable image and database. No inherited application settings.
set -euo pipefail
set +x
unset CDPATH
cd "$(dirname "$0")/.."
umask 077
if [[ $# -ne 0 ]]; then echo 'Usage: bash scripts/verify-containers.sh' >&2; exit 2; fi
command -v docker >/dev/null || { echo 'Install the Docker CLI and start a local Docker engine.' >&2; exit 1; }
# Only target a local Unix socket. Pin it for the whole run, including cleanup.
endpoint=${DOCKER_HOST:-}
if [[ -n ${DOCKER_CONTEXT:-} || -z $endpoint ]]; then
  endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}')
fi
case "$endpoint" in unix:///*) ;; *) echo 'Select a local Docker context.' >&2; exit 1 ;; esac
unset DOCKER_CONTEXT DOCKER_DEFAULT_PLATFORM COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_ENV_FILES COMPOSE_PROFILES
export DOCKER_HOST="$endpoint"
docker info >/dev/null
docker compose version >/dev/null
random_hex() { od -An -N "$1" -tx1 /dev/urandom | tr -d '[:space:]'; }
project="mandate-verify-$(random_hex 12)"
export VERIFY_DB="$project-db" VERIFY_IMAGE="mandate:$project"
# Colima has its own /tmp. On macOS use the shared home directory.
parent=/tmp
if [[ $(uname -s) == Darwin ]]; then parent=${HOME:?Set HOME to a shared local directory}; fi
parent=${MANDATE_VERIFY_PARENT:-$parent}
[[ $parent == /* && -d $parent ]] || { echo 'Use an existing absolute MANDATE_VERIFY_PARENT.' >&2; exit 1; }
parent=$(cd -P "$parent" && pwd -P)
case "$parent/" in
  "$(pwd -P)/"*) echo 'Keep verification files outside the Docker build context.' >&2; exit 1 ;;
esac
VERIFY_DIR=$(mktemp -d "$parent/mandate-check.XXXXXXXXXX")
export VERIFY_DIR
compose=(docker compose --env-file "$VERIFY_DIR/empty.env" -p "$project" -f deployment/verify.compose.yaml)
started=false
built=false
cleanup() {
  local code=$?
  trap - EXIT
  if [[ $started == true ]]; then
    "${compose[@]}" down --volumes --timeout 5 || { echo "Cleanup failed for $project" >&2; code=1; }
  fi
  if [[ $built == true ]]; then docker image rm "$VERIFY_IMAGE" >/dev/null || code=1; fi
  rm -rf -- "$VERIFY_DIR" || code=1
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
touch "$VERIFY_DIR/empty.env"
echo "Checking $project"
docker build --pull --tag "$VERIFY_IMAGE" .
built=true
docker image inspect --format 'Image {{.Id}} {{.Os}}/{{.Architecture}} user {{.Config.User}}' "$VERIFY_IMAGE"
test "$(docker image inspect --format '{{.Config.User}}' "$VERIFY_IMAGE")" = '10001:10001'

# All files are under a 0700 directory. Individual files must be readable
# by the two different container users when Docker bind mounts them.
random_hex 32 > "$VERIFY_DIR/api-key"
random_hex 32 > "$VERIFY_DIR/db-password"
api_password=$(random_hex 32)
printf 'postgresql://deployer:%s@127.0.0.1:5432/mandate' "$(cat "$VERIFY_DIR/db-password")" > "$VERIFY_DIR/deploy-url"
printf 'postgresql://mandate_api:%s@127.0.0.1:5432/mandate' "$api_password" > "$VERIFY_DIR/api-url"
cat > "$VERIFY_DIR/roles.sql" <<SQL
CREATE ROLE mandate_api LOGIN PASSWORD '$api_password';
CREATE ROLE mandate_expiry_worker NOLOGIN;
CREATE ROLE mandate_approval_expiry_worker NOLOGIN;
CREATE ROLE mandate_outbox_worker NOLOGIN;
CREATE ROLE mandate_maintenance NOLOGIN;
CREATE ROLE mandate_operator NOLOGIN;
SQL
unset api_password
docker run --rm --network none --read-only --cap-drop ALL "$VERIFY_IMAGE" node -e '
  const pair = require("node:crypto").generateKeyPairSync("ed25519");
  process.stdout.write(pair.privateKey.export({format:"pem",type:"pkcs8"}));
  process.stdout.write(pair.publicKey.export({format:"pem",type:"spki"}));
' > "$VERIFY_DIR/keys"
sed -n '/BEGIN PRIVATE KEY/,/END PRIVATE KEY/p' "$VERIFY_DIR/keys" > "$VERIFY_DIR/private-key"
sed -n '/BEGIN PUBLIC KEY/,/END PUBLIC KEY/p' "$VERIFY_DIR/keys" > "$VERIFY_DIR/public-key"
test -s "$VERIFY_DIR/private-key" && test -s "$VERIFY_DIR/public-key" || exit 1
chmod 0444 "$VERIFY_DIR"/{roles.sql,db-password,deploy-url,api-url,api-key,private-key,public-key}

"${compose[@]}" config --quiet
started=true
"${compose[@]}" up --wait --wait-timeout 120 db
"${compose[@]}" run --rm -T migrate
"${compose[@]}" run --rm -T configure
"${compose[@]}" up --wait --wait-timeout 120 api
"${compose[@]}" exec -T api node deployment/verify-smoke.js
