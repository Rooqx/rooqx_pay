#!/usr/bin/env bash
# Explicit independent lanes; use a fresh private evidence directory per run.
set -uo pipefail
umask 077
root=$(cd "$(dirname "$0")/../.." && pwd -P)
cd "$root"
lane=${1:?choose repo, product, cli, compose, compatibility, restore, browser, redis, merchant-docker, merchant-native}
: "${RQXP045_EVIDENCE:?absolute fresh evidence directory required}"
: "${RQXP045_STORE:?absolute private pnpm store required}"
[[ $RQXP045_EVIDENCE == /* && $RQXP045_STORE == /* ]] || exit 2
ev=$(realpath -m "$RQXP045_EVIDENCE"); store=$(realpath -m "$RQXP045_STORE")
overlap(){ [[ $1 == "$2" || $1 == / || $2 == / || $1 == "$2/"* || $2 == "$1/"* ]]; }
if overlap "$ev" "$root" || overlap "$store" "$root" || overlap "$ev" "$store"; then echo 'Use disjoint private directories'; exit 2; fi
mkdir -p "$store" "$ev" || exit 2
[[ -z $(find "$ev" -mindepth 1 -print -quit) ]] || { echo 'Fresh evidence directory required'; exit 2; }
export NEXT_TELEMETRY_DISABLED=1 RQXP_TEST_STORE="$store"
failures=0
gate(){
  name=$1; shift
  printf '%q ' "$@" > "$ev/$name.command"; printf '\n' >> "$ev/$name.command"
  date -u +%FT%TZ > "$ev/$name.start"
  rc=0; "$@" > "$ev/$name.raw" 2>&1 || rc=$?
  date -u +%FT%TZ > "$ev/$name.end"
  if sed -E 's#postgres(ql)?://[^[:space:]]+#postgresql://[redacted]#g;s#(gh[pousr]_|github_pat_)[A-Za-z0-9_]+#[redacted]#g;s#(sk|rk|whsec)_(test|live)_[A-Za-z0-9_]+#[synthetic-redacted]#g' "$ev/$name.raw" > "$ev/$name.log"; then rm "$ev/$name.raw"; else rc=1; fi
  printf '%s\n' "$rc" > "$ev/$name.exit"
  case $rc in 0) state=passed;; 77) state=blocked;; *) state=failed;; esac
  echo "$state" > "$ev/$name.status"; echo "$name $state ($rc)"
  [[ $rc == 0 ]] || failures=$((failures+1))
}
blocked(){
  gate "$1" bash -c 'echo "$1"; exit 77' blocked "$2"
}
negative(){
  name=$1; expected=$2; shift 2
  gate "$name" bash -c 'set +e; match=$1; shift; "$@" > "$RQXP045_NEG_LOG" 2>&1; rc=$?; cat "$RQXP045_NEG_LOG"; test "$rc" = 1 && grep -Fq "$match" "$RQXP045_NEG_LOG"' negative "$expected" "$@"
}
export RQXP045_NEG_LOG="$ev/negative-private.tmp"
gate identity git show -s '--format=%H %T %P'
gate node-version node --version
gate pnpm-version pnpm --version
if ! grep -Eq '^v24\.' "$ev/node-version.log" || ! grep -qx '11.25.0' "$ev/pnpm-version.log"; then echo 'Node24/pnpm11.25 required'; exit 77; fi
case "$lane" in
  repo)
    gate install pnpm install --frozen-lockfile --store-dir "$store"
    if [[ $(cat "$ev/install.exit") == 0 ]]; then
      for command in build lint architecture publint attw test:unit test:contracts; do gate "$command" pnpm "$command"; done
      if command -v docker >/dev/null && docker info >/dev/null 2>&1; then gate test:integration pnpm test:integration; else blocked test:integration 'Official Docker PG16 unavailable'; fi
    else
      for command in build lint architecture publint attw test:unit test:contracts test:integration; do blocked "$command" 'Frozen install failed'; done
    fi;;
  product)
    if [[ ! -f apps/standalone/dist/index.js || ! -f apps/playground/.next/BUILD_ID ]]; then blocked product 'Build required first'; else
      negative cross-surface-negative 'control contains forbidden plaintext' env RQXP045_NEGATIVE=plaintext node --test tests/slice-4/cross-surface.test.mjs
      gate cross-surface node --test tests/slice-4/cross-surface.test.mjs
      gate standalone pnpm --filter @rooqx-pay/standalone test
      gate dashboard pnpm --filter @rooqx-pay/dashboard test
      gate merchant pnpm --filter @rooqx-pay/playground test:merchant
      gate production-store env RQXP042_EVIDENCE="$ev/production-store" bash apps/playground/test/run-prod.sh
    fi;;
  cli)
    gate cli-native node --experimental-transform-types --test packages/cli/test/doctor-native.test.mjs packages/cli/test/files-native.test.mjs packages/cli/test/operations.test.mjs packages/cli/test/correction-01.test.mjs packages/cli/test/fixture-admission.test.mjs packages/cli/test/string-object.test.mjs
    gate cli-packed node --test packages/cli/test/packed.test.mjs
    gate guidance node --test packages/cli/test/guidance/*.test.mjs
    if command -v docker >/dev/null && docker info >/dev/null 2>&1; then gate cli-postgres node --experimental-transform-types --test packages/cli/test/operations-postgres.test.mjs; else blocked cli-postgres 'Official PostgreSQL fixture Docker unavailable'; fi;;
  compose)
    if command -v docker >/dev/null && docker info >/dev/null 2>&1 && docker compose version >/dev/null; then
      gate compose-assertion-controls bash tests/slice-4/compose-assertions.test.sh
      gate compose-negative bash -c 'source tests/slice-4/compose-assertions.sh; rc=0; env RQXP045_NEGATIVE=compose bash tests/slice-4/compose.sh > "$RQXP045_NEG_LOG" 2>&1 || rc=$?; cat "$RQXP045_NEG_LOG"; compose_assert_negative_result "$rc" "$RQXP045_NEG_LOG"'
      if [[ $(cat "$ev/compose-negative.exit") == 0 && $(cat "$ev/compose-assertion-controls.exit") == 0 ]]; then
        gate compose env -u RQXP045_NEGATIVE bash tests/slice-4/compose.sh
      else blocked compose 'Required negative or assertion control failed'; fi
    else blocked compose 'Docker/Compose unavailable'; fi;;
  compatibility)
    gate compatibility env RQXP043_BASE=feedc24b4325a3965aa50abddc8f2d0257d0f80f RQXP043_STORE="$store" RQXP043_EVIDENCE="$ev/compatibility" bash tests/compatibility/run.sh;;
  restore)
    gate restore env RQXP044_STORE="$store" RQXP044_EVIDENCE="$ev/restore" bash tests/restore-rehearsal/run.sh;;
  browser)
    if [[ -n ${RQXP_BROWSER_MODULE:-} ]] && command -v docker >/dev/null && docker info >/dev/null 2>&1; then
      for engine in chromium webkit; do gate "checkout-$engine" env RQXP_BROWSER_ENGINE="$engine" pnpm --filter @rooqx-pay/core exec vitest run --config vitest.config.ts --project integration test/integration/hosted-checkout/checkout.test.ts; done
    else blocked checkout-browser 'Playwright module and official PG16 Docker required'; fi
    if [[ -n ${RQXP_BROWSER_MODULE:-} ]]; then
      consumer=$(mktemp -d /tmp/rqxp045-dashboard-XXXXXXXX)
      gate dashboard-packed node packages/dashboard/test/browser/prepare-consumer.mjs "$root" "$consumer"
      if [[ $(cat "$ev/dashboard-packed.exit") == 0 ]]; then
        for engine in chromium webkit; do gate "embedded-$engine" node packages/dashboard/test/browser/browser-mock.mjs "$consumer" "$ev/embedded-$engine" "$engine"; done
        gate dashboard-standalone node packages/dashboard/test/standalone/browser.mjs "$consumer" "$ev/standalone-browser"
      fi
      rm -rf -- "$consumer"
    else blocked dashboard-browser 'Playwright module required'; fi;;
  redis)
    if command -v redis-server >/dev/null && command -v docker >/dev/null && docker info >/dev/null 2>&1; then gate real-bullmq env RQXP_REAL_BULLMQ=1 pnpm --filter @rooqx-pay/core exec vitest run --config vitest.config.ts --project integration test/integration/hooks/delivery.test.ts; else blocked real-bullmq 'Redis binary and official PG16 Docker required'; fi;;
  merchant-docker)
    if command -v docker >/dev/null && docker info >/dev/null 2>&1; then gate recovery pnpm --filter @rooqx-pay/core exec vitest run --config vitest.config.ts --project integration test/integration/rqxp042-recovery/recovery.test.ts; else blocked recovery 'Official PG16 Docker required'; fi;;
  merchant-native)
    if [[ -n ${RQXP042_PG_BIN:-} && -n ${RQXP042_PG_SHARE:-} ]]; then
      gate native-store env RQXP042_EVIDENCE="$ev/native-store" bash apps/playground/test/run-native.sh
      gate native-recovery pnpm --filter @rooqx-pay/core exec vitest run --config ../../apps/playground/test/native-core.config.mjs test/integration/rqxp042-recovery/recovery.test.ts
    else blocked native-store 'PG16 bin and share required (supplemental only)'; fi;;
  *) echo 'Unknown lane'; exit 2;;
esac
rm -f "$RQXP045_NEG_LOG"
gate clean-source bash -c 'git diff --exit-code; test -z "$(git status --porcelain)"'
echo "Failures or blockers: $failures"
(( failures == 0 ))
