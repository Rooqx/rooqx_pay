#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
: "${RQXP042_PG_BIN:?path to PostgreSQL 16 bin}"
: "${RQXP042_PG_SHARE:?path to PostgreSQL 16 share}"
: "${RQXP042_EVIDENCE:?private evidence directory}"
export PATH="$RQXP042_PG_BIN:$PATH"
export RQXP042_PG_PORT=30429 RQXP042_ORIGIN=http://127.0.0.1:30420 RQXP042_SUPERUSER=rqxp042_probe
[[ $(postgres --version) == *" 16."* ]]
root=$(mktemp -d /tmp/rqxp042_native_XXXXXXXX)
server=""
cleanup(){
  status=$?; trap - EXIT
  if [[ -n "$server" ]]; then kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; fi
  if [[ -f "$root/data/postmaster.pid" ]]; then
    for _ in {1..30}; do
      remaining=$(PGPASSWORD="$RQXP042_SUPER_PASSWORD" psql -X -qAt -h 127.0.0.1 -p "$RQXP042_PG_PORT" -U "$RQXP042_SUPERUSER" -d postgres -c "SELECT count(*) FROM pg_stat_activity WHERE usename='rqxp042_runtime'" 2>/dev/null || echo unknown)
      [[ "$remaining" == 0 ]] && break
      sleep .2
    done
    echo "Runtime sessions before PostgreSQL shutdown: $remaining" >> "$RQXP042_EVIDENCE/native-cleanup.log"
    [[ "$remaining" == 0 ]] || status=1
  fi
  if [[ -f "$root/data/postmaster.pid" ]]; then pg_ctl -D "$root/data" -m fast -w stop >> "$RQXP042_EVIDENCE/native-cleanup.log" 2>&1 || status=1; fi
  if [[ -f "$root/data/postmaster.pid" ]]; then echo "Database shutdown unconfirmed" >> "$RQXP042_EVIDENCE/native-cleanup.log"; exit 1; fi
  rm -rf -- "$root"; echo "Database stopped; unique disposable directory removed." >> "$RQXP042_EVIDENCE/native-cleanup.log"
  exit "$status"
}
trap cleanup EXIT
mkdir -p "$RQXP042_EVIDENCE"
export RQXP042_TEST_DATABASE="rqxp042_$(basename "$root" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9' | tail -c 12)"
export RQXP042_SUPER_PASSWORD=$(openssl rand -hex 24)
printf '%s\n' "$RQXP042_SUPER_PASSWORD" > "$root/pw"
initdb -D "$root/data" -L "$RQXP042_PG_SHARE" --auth=scram-sha-256 --pwfile="$root/pw" -U "$RQXP042_SUPERUSER" --no-locale > "$RQXP042_EVIDENCE/native-initdb.log"
# Cloud shell permits local TCP but not Unix-domain sockets. Keep password auth mandatory.
pg_ctl -D "$root/data" -l "$root/postgres.log" -o "-h 127.0.0.1 -p $RQXP042_PG_PORT -c unix_socket_directories=" -w start
export RQXP042_FIXTURE_FILE="$root/config.json"
export RQXP042_TEST_AUTHORITY_DIR="$root/rqxp042_authority_fixture"
export RQXP042_STORE_DIR="$root/rqxp042_merchant_fixture"
mkdir -m700 "$RQXP042_TEST_AUTHORITY_DIR" "$RQXP042_STORE_DIR"
node test/pg-install.mjs
export RQXP042_INSTALLATION_MODULE="$PWD/test/pg-installation.mjs" RQXP042_TEST_LOST_REPLY=1
node --input-type=module -e 'import {runtime} from "./app/store/runtime.ts"; const r=await runtime(); console.log("Installed public SDK configuration accepted",!!r.pay); await r.pay?.close()'
node node_modules/next/dist/bin/next dev --hostname 127.0.0.1 --port 30420 > "$RQXP042_EVIDENCE/native-next.log" 2>&1 &
server=$!
for _ in {1..60}; do curl -fsS "$RQXP042_ORIGIN/api/shop" >/dev/null 2>&1 && break; kill -0 "$server"; sleep .25; done
node test/http.test.mjs
# Drain the actual app server before the database cleanup; no browser
# navigation reaches the synthetic external sentinel.
python3 - "$RQXP042_TEST_AUTHORITY_DIR/authority.sqlite" "$RQXP042_STORE_DIR/merchant.sqlite" <<'PY'
import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
 n=db.execute("SELECT count(*) FROM sends").fetchone()[0]
 assert n==4,n
 print("Synthetic transport distinct committed sends",n)
with sqlite3.connect(sys.argv[2]) as db:
 for name in ("receipts","delivery","resolution","returns"):
  count=db.execute("select count(*) from "+name).fetchone()[0];assert count==0,(name,count);print("Merchant",name,count)
PY
# Owner fixture read-only evidence, not financial writes.
export PGPASSWORD="$RQXP042_SUPER_PASSWORD"
psql -X -qAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$RQXP042_PG_PORT" -U "$RQXP042_SUPERUSER" -d "$RQXP042_TEST_DATABASE" <<'SQL'
SELECT 'checkout_sessions='||count(*) FROM rqxp042_engine.checkout_sessions;
SELECT 'provider_transactions='||count(*) FROM rqxp042_engine.provider_transactions;
SELECT 'webhook_events='||count(*) FROM rqxp042_engine.webhook_events;
SELECT 'purchase_receipts='||count(*) FROM rqxp042_engine.purchase_receipts;
SELECT 'entitlement_grants='||count(*) FROM rqxp042_engine.entitlement_grants;
SELECT 1 / CASE WHEN (SELECT count(*) FROM rqxp042_engine.checkout_sessions)=4 AND (SELECT count(*) FROM rqxp042_engine.provider_transactions)=4 AND (SELECT count(*) FROM rqxp042_engine.webhook_events)=1 AND (SELECT count(*) FROM rqxp042_engine.purchase_receipts)=0 AND (SELECT count(*) FROM rqxp042_engine.entitlement_grants)=0 THEN 1 ELSE 0 END;
SQL
if [[ ${RQXP042_RUN_BROWSER:-0} == 1 ]]; then
  python3 test/browser.py
fi
