#!/usr/bin/env bash
# Run from an independent clone. No external DSNs or backup inputs are accepted.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
node --input-type=module -e 'import {assertFreshTarget} from "./tests/restore-rehearsal/operator.mjs";assertFreshTarget(process.argv.slice(1),process.env)' -- "$@"
: "${RQXP044_EVIDENCE:?set a new private, absolute evidence directory outside the clone}"
: "${RQXP044_STORE:?set a private, absolute pnpm store directory outside the clone}"
[[ "$RQXP044_EVIDENCE" = /* && "$RQXP044_STORE" = /* ]]
RQXP044_EVIDENCE=$(realpath -m -- "$RQXP044_EVIDENCE")
RQXP044_STORE=$(realpath -m -- "$RQXP044_STORE")
root=$(pwd -P)
case "$RQXP044_EVIDENCE/" in "$root/"*) exit 77;; esac
case "$RQXP044_STORE/" in "$root/"*) exit 77;; esac
mkdir -m 700 "$RQXP044_EVIDENCE"
export CI=true
ev="$RQXP044_EVIDENCE"
failures=0
gate(){
  local name=$1; shift
  printf '%q ' "$@" > "$ev/$name.command"; printf '\n' >> "$ev/$name.command"
  date -u +'%FT%TZ' > "$ev/$name.start"
  local rc=0
  "$@" > "$ev/$name.log" 2>&1 || rc=$?
  date -u +'%FT%TZ' > "$ev/$name.end"
  # Logs contain only synthetic data. Scrub URI userinfo as a precaution.
  sed -E -i 's#(postgres(ql)?://)[^/@ ]+@#\1[redacted]@#g;s#(https?://)[^/@ ]+:[^/@ ]+@#\1[redacted]@#g' "$ev/$name.log"
  printf '%s\n' "$rc" > "$ev/$name.exit"
  printf '%s %s\n' "$name" "$rc" | tee -a "$ev/gates.txt"
  if [[ "$rc" != 0 ]]; then failures=$((failures+1)); fi
}
gate identity git show -s --format='%H %T %P %s' HEAD
gate versions bash -c 'node -v; pnpm -v; docker version --format "{{.Server.Version}}"'
gate offline-model node --test tests/restore-rehearsal/operator.test.mjs tests/restore-rehearsal/authority.test.mjs tests/restore-rehearsal/projection.test.mjs
if [[ "${RQXP044_ONLINE_INSTALL:-0}" = 1 ]]; then
  gate install pnpm install --frozen-lockfile --store-dir "$RQXP044_STORE"
else
  gate install pnpm install --offline --frozen-lockfile --store-dir "$RQXP044_STORE"
fi
dependent(){
  local name=$1; shift
  if [[ "$(cat "$ev/install.exit")" = 0 ]]; then gate "$name" "$@"; return; fi
  # pnpm may auto-install while resolving scripts. Never let a failed frozen
  # installation trigger an unapproved second installation through a dependent gate.
  printf '%q ' "$@" > "$ev/$name.command"; printf '\n' >> "$ev/$name.command"
  date -u +'%FT%TZ' > "$ev/$name.start"
  printf 'BLOCKED: frozen dependency installation failed; command not invoked.\n' > "$ev/$name.log"
  date -u +'%FT%TZ' > "$ev/$name.end"
  printf '77\n' > "$ev/$name.exit"
  printf '%s blocked 77\n' "$name" | tee -a "$ev/gates.txt"
  failures=$((failures+1))
}
for gateName in build lint architecture publint attw test:unit test:contracts; do dependent "$gateName" pnpm "$gateName"; done
# Each focused invocation creates its own PostgreSQL volume and independent journal/authority.
dependent restore-focused-1 pnpm --filter @rooqx-pay/core exec vitest run --config vitest.config.ts --project integration test/integration/rqxp044-restore/restore.test.ts
dependent restore-focused-2 pnpm --filter @rooqx-pay/core exec vitest run --config vitest.config.ts --project integration test/integration/rqxp044-restore/restore.test.ts
dependent test:integration pnpm test:integration
gate clean-source bash -c 'git diff --exit-code; test -z "$(git status --porcelain)"'
(( failures == 0 ))
