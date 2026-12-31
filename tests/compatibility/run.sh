#!/usr/bin/env bash
# Private test resources only; the consumer matrix never provisions paid services.
set -uo pipefail
umask 077
ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"
cd "$ROOT"
EVIDENCE="${RQXP043_EVIDENCE:?absolute external evidence directory required}"
STORE="${RQXP043_STORE:?absolute private pnpm store required}"
reject_paths(){ echo "use disjoint private evidence/store directories outside checkout" >&2; exit 2; }
[[ "$EVIDENCE" == /* && "$STORE" == /* ]] || reject_paths
# Resolve even non-existent leaf directories before any writes. Reject nesting in
# either direction, including an ancestor of the checkout and symlink aliases.
EVIDENCE="$(realpath -m -- "$EVIDENCE")" || reject_paths
STORE="$(realpath -m -- "$STORE")" || reject_paths
overlaps(){ [[ "$1" == "$2" || "$1" == / || "$2" == / || "$1" == "$2"/* || "$2" == "$1"/* ]]; }
if overlaps "$EVIDENCE" "$ROOT" || overlaps "$STORE" "$ROOT" || overlaps "$EVIDENCE" "$STORE"; then reject_paths; fi
mkdir -p -- "$EVIDENCE" "$STORE" || reject_paths
[[ "$(realpath -e -- "$EVIDENCE")" == "$EVIDENCE" && "$(realpath -e -- "$STORE")" == "$STORE" ]] || reject_paths
# A previous run's .exit files must never admit a new run. The private store may
# be warm; the evidence directory must be empty before starting.
if [[ -n "$(find "$EVIDENCE" -mindepth 1 -maxdepth 1 -print -quit)" ]];then echo "fresh empty evidence directory required" >&2;exit 2;fi
export RQXP043_EVIDENCE="$EVIDENCE"
export RQXP043_STORE="$STORE"
export NEXT_TELEMETRY_DISABLED=1
failures=0
gate(){
  local name="$1"; shift
  { printf 'start=%s\n' "$(date -u +%FT%TZ)"; printf '%q ' "$@"; printf '\n'; } > "$EVIDENCE/$name.command"
  "$@" > "$EVIDENCE/$name.raw" 2>&1
  local rc=$?
  # Do not return raw fixture credentials, local paths or capability URLs.
  local root_pattern store_pattern
  root_pattern="$(printf '%s' "$ROOT" | sed 's/[][\.^$*+?(){}|#\\]/\\&/g')"
  store_pattern="$(printf '%s' "$STORE" | sed 's/[][\.^$*+?(){}|#\\]/\\&/g')"
  if sed -E "s#$root_pattern#<checkout>#g; s#$store_pattern#<store>#g; s#postgres(ql)?://[^[:space:]]+#postgresql://[redacted]#g; s#(gh[pousr]_|github_pat_)[A-Za-z0-9_]+#[redacted]#g; s#(sk|whsec)_test_[A-Za-z0-9_]+#[synthetic-redacted]#g" "$EVIDENCE/$name.raw" > "$EVIDENCE/$name.log";then
    rm -f "$EVIDENCE/$name.raw"
  else
    echo "sanitization failed; private raw log quarantined" >&2
    # Failure to preserve safely sanitized evidence cannot admit any dependent.
    rc=1
  fi
  printf '%s\n' "$rc" > "$EVIDENCE/$name.exit"
  printf 'end=%s\n' "$(date -u +%FT%TZ)" >> "$EVIDENCE/$name.command"
  if ((rc==0));then echo passed > "$EVIDENCE/$name.status"
  else echo failed > "$EVIDENCE/$name.status";failures=$((failures+1));fi
  echo "$name rc=$rc"
}
blocked(){
  local name="$1" reason="$2"
  printf 'blocked: %s\n' "$reason" > "$EVIDENCE/$name.blocked"
  printf '77\n' > "$EVIDENCE/$name.exit"
  printf 'blocked\n' > "$EVIDENCE/$name.status"
  printf 'at=%s\nnot executed: %s\n' "$(date -u +%FT%TZ)" "$reason" > "$EVIDENCE/$name.command"
  echo "$name BLOCKED ($reason)"
  failures=$((failures+1))
}
passed(){ [[ -f "$EVIDENCE/$1.status" && "$(cat "$EVIDENCE/$1.status")" == passed ]]; }
# Run offline implementation checks even if install/build is blocked.
gate offline-tests node --test tests/compatibility/*.test.mjs
gate checkout-authority-native node --experimental-transform-types --test packages/core/test/unit/hosted-checkout/checkout-authority-native.test.mjs
gate identities git show -s '--format=%H %T %P'
gate runtime-version node --version
gate pnpm-version pnpm --version
if [[ -n "${RQXP043_NODE22:-}" && -x "$RQXP043_NODE22" ]];then
  gate minimum-runtime "$RQXP043_NODE22" --version
  if ! passed minimum-runtime || ! grep -qx v22.14.0 "$EVIDENCE/minimum-runtime.log";then
    echo "minimum runtime must be exactly v22.14.0" >&2
    printf 'failed\n' > "$EVIDENCE/minimum-runtime.status"
    failures=$((failures+1))
    unset RQXP043_NODE22
  fi
else
  blocked minimum-runtime "exact Node22.14.0 binary absent"
  unset RQXP043_NODE22
fi
if passed runtime-version && grep -Eq '^v24\.[0-9]+\.[0-9]+$' "$EVIDENCE/runtime-version.log" && passed pnpm-version && grep -qx '11.25.0' "$EVIDENCE/pnpm-version.log";then
  if [[ "${RQXP043_OFFLINE:-1}" == 1 ]]; then
    gate install pnpm install --frozen-lockfile --offline --store-dir "$STORE"
  elif [[ "${RQXP043_OFFLINE:-1}" == 0 ]]; then
    gate install pnpm install --frozen-lockfile --store-dir "$STORE"
  else
    blocked install "RQXP043_OFFLINE must be 0 or 1"
  fi
else
  blocked install "Node24 and pnpm11.25.0 required"
fi
if passed install;then
  gate build pnpm build --force
  # These two diagnostics use source and require dependencies but not packed builds.
  gate architecture pnpm architecture
  gate unit pnpm test:unit
else
  blocked build "frozen install failed"
  blocked architecture "frozen install failed"
  blocked unit "frozen install failed"
fi
if passed build;then
  gate lint pnpm lint
  gate publint pnpm publint
  gate attw pnpm attw
  gate contracts pnpm test:contracts
else
  for name in lint publint attw contracts;do blocked "$name" "frozen install/build not passed";done
fi
if command -v docker >/dev/null;then
  gate docker-preflight docker info --format '{{.ServerVersion}}'
else
  blocked docker-preflight "Docker CLI unavailable"
fi
if passed docker-preflight;then
  gate docker-image docker image inspect postgres:16 --format '{{.Id}}'
else
  blocked docker-image "Docker server not verified"
fi
# The actual PG16 probe imports pg from the frozen install. Do not run it on
# incomplete dependencies and do not apply a host override without real proof.
unset TESTCONTAINERS_HOST_OVERRIDE
if passed install && passed docker-image;then
  gate docker-loopback bash apps/playground/test/recovery-a/docker-probe.sh "$EVIDENCE/official-probe" normal
else
  blocked docker-loopback "frozen install and Docker image required"
fi
export RQXP043_RUNTIME_READY=0
if passed docker-loopback && grep -q 'Confirmed official PostgreSQL 16 loopback' "$EVIDENCE/official-probe/docker-loopback.log";then
  export TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1
  export RQXP043_RUNTIME_READY=1
fi
if passed build;then
  # Pack/install/export/CLI diagnostics can still run if the DB is unavailable.
  # Matrix explicitly records its real-PG section as blocked in that case.
  gate matrix node tests/compatibility/matrix.mjs
else
  blocked matrix "frozen install/build not passed; no stale packs or implicit installs"
fi
if passed build && [[ "$RQXP043_RUNTIME_READY" == 1 ]];then
  gate full-integration pnpm test:integration
else
  blocked full-integration "successful frozen build and actual PG16 Docker loopback required"
fi
BASE="${RQXP043_BASE:-$(git config rqxp.base || git rev-parse HEAD^)}"
if [[ ! "$BASE" =~ ^[a-f0-9]{40}$ ]];then echo "invalid base";exit 2;fi
gate diff-check git diff --check "$BASE" HEAD
if [[ -n "$(git status --porcelain)" ]];then echo "dirty checkout" > "$EVIDENCE/clean-status.log";failures=$((failures+1));else echo "clean tracked checkout" > "$EVIDENCE/clean-status.log";fi
printf 'gate_failures=%s\n' "$failures"
((failures==0))
