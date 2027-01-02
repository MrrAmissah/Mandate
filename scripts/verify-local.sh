#!/usr/bin/env bash
# Always use a private, disposable cluster. Never migrate a supplied database.
set -euo pipefail
cd "$(dirname "$0")/.."
mode=${1:---full}
if [[ $# -gt 1 || ( $mode != --full && $mode != --no-image ) ]]; then
  echo 'Usage: npm run verify:local -- [--full|--no-image]' >&2
  exit 2
fi
unset DATABASE_URL PGDATABASE PGHOST PGPORT PGUSER PGPASSWORD PGSERVICE PGOPTIONS
for tool in node python3 npm openssl initdb pg_ctl pg_dump pg_restore; do
  command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 1; }
done
for tool in initdb pg_ctl pg_dump pg_restore; do
  "$tool" --version | grep -q 'PostgreSQL) 16\.' || { echo "Expected PostgreSQL 16 for $tool" >&2; exit 1; }
done
node --version | grep -Fx v22.24.0 || { echo "Expected Node.js 22.24.0 to match CI" >&2; exit 1; }
if [[ $mode == --full ]]; then docker info >/dev/null; fi
if docker compose version >/dev/null 2>&1; then
  compose=(docker compose)
else
  docker-compose version >/dev/null
  compose=(docker-compose)
fi
tmp=$(mktemp -d)
tmp=$(cd "$tmp" && pwd -P)
cluster=$tmp/cluster
image=mandate:verify-$(node -p 'crypto.randomUUID()')
built=false
cleanup() {
  if [[ -e $cluster/postmaster.pid ]]; then
    pg_ctl -D "$cluster" -m fast -w stop || { echo "Check cluster at $cluster" >&2; exit 1; }
  fi
  rm -rf -- "$tmp"
  if [[ $built == true ]]; then docker image rm "$image" >/dev/null; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$tmp/source"
cp -R CONTRIBUTING.md .github .dockerignore .env.example Dockerfile LICENSE README.md assets deployment docs examples migrations openapi openapi.yaml package*.json packages scripts src test "$tmp/source/"
cd "$tmp/source"
npm ci --ignore-scripts --no-audit --no-fund
npm run check
node scripts/check-local-load.js
npm sbom --sbom-format=cyclonedx --omit=dev --package-lock-only > "$tmp/runtime-sbom.json"
npm run package:receipt-verifier

port=$(node -e "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
secret=$(node -p 'crypto.randomBytes(32).toString("hex")')
printf '%s\n' "$secret" > "$tmp/password"
initdb -D "$cluster" -U mandate --locale=C --encoding=UTF8 --auth=scram-sha-256 --pwfile="$tmp/password" >/dev/null
rm "$tmp/password"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -sha256 \
  -subj /CN=localhost -addext 'subjectAltName=IP:127.0.0.1' \
  -keyout "$cluster/server.key" -out "$cluster/server.crt" 2>"$tmp/cert.log"
chmod 600 "$cluster/server.key"
printf '%s\n' 'ssl=on' >> "$cluster/postgresql.conf"
pg_ctl -D "$cluster" -l "$tmp/postgres.log" -o "-p $port -k '' -h 127.0.0.1" -w start
export DATABASE_URL="postgresql://mandate:$secret@127.0.0.1:$port/postgres"
node --input-type=module <<'JS'
import pg from 'pg';
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try { await client.query('CREATE DATABASE mandate'); } finally { await client.end(); }
JS
export DATABASE_URL="postgresql://mandate:$secret@127.0.0.1:$port/mandate"
node scripts/check-database-tls.js --untrusted
NODE_EXTRA_CA_CERTS="$cluster/server.crt" node scripts/check-database-tls.js
npm run migrate
NODE_EXTRA_CA_CERTS="$cluster/server.crt" node scripts/check-local-load.js --postgres
npm run test:postgres | tee "$tmp/integration.tap"
grep -Eq "^# skipped 0$" "$tmp/integration.tap" || { echo "Incomplete PostgreSQL suite" >&2; exit 1; }
unset DATABASE_URL secret
pg_ctl -D "$cluster" -m fast -w stop

if [[ $mode == --full ]]; then
  docker build --pull --tag "$image" .
  built=true
  test "$(docker image inspect "$image" --format '{{.Config.User}}')" = '10001:10001'
  docker run --rm --entrypoint node "$image" --version | grep -Fx 'v22.24.0'
else
  echo 'PARTIAL verification. Docker build, runtime user and image Node version skipped.' >&2
fi
fixture_dir=$tmp
printf '%s' 'postgresql://fixture' > "$fixture_dir/database-url"
printf '%s' 'fixture-api-key' > "$fixture_dir/api-key"
printf '%s' 'fixture-private-key' > "$fixture_dir/private-key"
printf '%s' 'fixture-public-key' > "$fixture_dir/public-key"
printf '%s\n' 'export default {};' > "$fixture_dir/outbox-handlers.js"
export MANDATE_IMAGE="$image" \
MANDATE_TENANT_ID=ten_ci \
MANDATE_TENANT_NAME='CI tenant' \
MANDATE_API_CREDENTIAL_ID=key_ci \
MANDATE_API_SCOPES=mandates:read,mandates:write \
MANDATE_KEY_ID=key_ci_ed25519 \
MANDATE_EXPIRY_WORKER_ID=expiry-ci-01 \
MANDATE_APPROVAL_EXPIRY_WORKER_ID=approval-expiry-ci-01 \
MANDATE_OUTBOX_WORKER_ID=outbox-ci-01 \
MANDATE_OUTBOX_HANDLER_FILE="$fixture_dir/outbox-handlers.js" \
MANDATE_MIGRATION_DATABASE_URL_FILE="$fixture_dir/database-url" \
MANDATE_API_DATABASE_URL_FILE="$fixture_dir/database-url" \
MANDATE_EXPIRY_DATABASE_URL_FILE="$fixture_dir/database-url" \
MANDATE_APPROVAL_EXPIRY_DATABASE_URL_FILE="$fixture_dir/database-url" \
MANDATE_OUTBOX_DATABASE_URL_FILE="$fixture_dir/database-url" \
MANDATE_API_KEY_SECRET_FILE="$fixture_dir/api-key" \
MANDATE_PRIVATE_KEY_SECRET_FILE="$fixture_dir/private-key" \
MANDATE_PUBLIC_KEY_SECRET_FILE="$fixture_dir/public-key"
"${compose[@]}" -f deployment/compose.production.yaml config --quiet
"${compose[@]}" -f deployment/compose.production.yaml -f deployment/monitor.compose.yaml config --quiet
MANDATE_WEBHOOK_ENDPOINT_ID="whe_$(printf '%064d' 0)" \
MANDATE_WEBHOOK_URL=https://example.org/mandate \
MANDATE_WEBHOOK_SECRET_FILE="$fixture_dir/api-key" \
"${compose[@]}" -f deployment/compose.production.yaml -f deployment/compose.webhooks.yaml config --quiet
