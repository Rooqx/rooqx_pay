#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
: "${RQXP042_EVIDENCE:?private evidence directory}"
export RQXP042_ORIGIN=http://127.0.0.1:30420
unset RQXP042_INSTALLATION_MODULE
export RQXP042_STORE_DIR=$(mktemp -d /tmp/rqxp042_production_XXXXXXXX)
server=""
cleanup(){
  status=$?; trap - EXIT
  if [[ -n "$server" ]]; then kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; fi
  rm -rf -- "$RQXP042_STORE_DIR"
  echo 'Production server stopped; disposable merchant directory removed.'
  exit "$status"
}
trap cleanup EXIT
mkdir -p "$RQXP042_EVIDENCE"
node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 30420 > "$RQXP042_EVIDENCE/production-next.log" 2>&1 &
server=$!
for _ in {1..60}; do curl -fsS "$RQXP042_ORIGIN/api/shop" >/dev/null 2>&1 && break; kill -0 "$server"; sleep .25; done
node test/http.test.mjs
if [[ ${RQXP042_RUN_BROWSER:-0} == 1 ]]; then python3 test/browser.py; python3 test/return-browser.py; fi
