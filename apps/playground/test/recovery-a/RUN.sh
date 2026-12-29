#!/usr/bin/env bash
# One entry point. Run in a private restored checkout, never a verifier's worktree.
set -uo pipefail
umask 077
cd "$(dirname "$0")/../../../.."
mode="${1:-docker}"
test "$mode" = docker || test "$mode" = native || { echo "Use docker or native"; exit 2; }
: "${RQXP042_EVIDENCE:?absolute private evidence directory outside the source checkout}"
: "${RQXP042_PNPM_STORE:?private dependency store}"
mkdir -p "$RQXP042_EVIDENCE" "$RQXP042_PNPM_STORE"
E="$(realpath "$RQXP042_EVIDENCE")"; STORE="$(realpath "$RQXP042_PNPM_STORE")"
export CI=1 XDG_CACHE_HOME="$E/cache" npm_config_cache="$E/npm-cache" PNPM_CONFIG_STORE_DIR="$STORE" NEXT_TELEMETRY_DISABLED=1 TURBO_TELEMETRY_DISABLED=1
test "$(node -p 'process.versions.node.split(".")[0]')" = 24 || exit 77
test "$(pnpm --version)" = 11.25.0 || exit 77
git merge-base --is-ancestor 586495d8139745d937b479789f1423de5257bbd4 HEAD || exit 2
test -z "$(git status --porcelain)" || { echo "Clean reviewed candidate required"; exit 2; }
bad=0
run(){ local name="$1";shift; printf '%q ' "$@" > "$E/$name.command"; printf '\n' >> "$E/$name.command"; "$@" > "$E/$name.log" 2>&1; local rc=$?; echo "$rc" > "$E/$name.exit"; if ((rc)); then bad=1; fi; echo "$name rc=$rc"; }
run identities git log -1 --format='%H %T'
run install pnpm install --frozen-lockfile --offline --store-dir "$STORE"
if [[ $(cat "$E/install.exit") != 0 ]]; then
  if [[ ${RQXP042_ALLOW_LOCKED_WARM:-0} != 1 ]]; then echo "Prepared offline dependency store unavailable; no validation bypass";exit 77;fi
  run install-warm pnpm install --frozen-lockfile --store-dir "$STORE"
  [[ $(cat "$E/install-warm.exit") = 0 ]] || exit 77
  # Disposable checkout only: remove the known dependency directories, not a global cache.
  rm -rf node_modules packages/{core,dashboard,cli,rqxp}/node_modules apps/{playground,standalone}/node_modules
  run install-frozen-retry pnpm install --frozen-lockfile --offline --store-dir "$STORE"
  [[ $(cat "$E/install-frozen-retry.exit") = 0 ]] || exit 77
  bad=0 # retain the environmental failure log; the clean frozen retry is authoritative
fi
run build pnpm build
run lint pnpm lint
run architecture pnpm architecture
run publint pnpm publint
run attw pnpm attw
run unit pnpm test:unit
run contracts pnpm test:contracts
run dashboard pnpm --filter @rooqx-pay/dashboard test
run merchant pnpm --filter @rooqx-pay/playground test:merchant
run packed bash apps/playground/test/recovery-a/packed.sh "$PWD" "$STORE"
run probe-shell-contract bash apps/playground/test/recovery-a/docker-probe-cleanup.test.sh
run production-pending env RQXP042_EVIDENCE="$E/production" bash apps/playground/test/run-prod.sh
if [[ "$mode" = docker ]]; then
  if ! docker info > "$E/docker-info.log" 2>&1; then echo "Official Docker integration blocked: daemon unavailable";exit 77;fi
  # Exercise both actual fixture lifecycles. Exit 75 is deliberate only
  # when the early probe confirms cleanup; any cleanup failure exits 1.
  run docker-probe-normal bash apps/playground/test/recovery-a/docker-probe.sh "$E/docker-normal" normal
  [[ $(cat "$E/docker-probe-normal.exit") = 0 ]] || exit 1
  mkdir -p "$E/docker-forced"
  printf '%q ' bash apps/playground/test/recovery-a/docker-probe.sh "$E/docker-forced" forced-early > "$E/docker-probe-forced.command"
  bash apps/playground/test/recovery-a/docker-probe.sh "$E/docker-forced" forced-early > "$E/docker-probe-forced.log" 2>&1
  forced=$?;echo "$forced" > "$E/docker-probe-forced.exit"
  [[ "$forced" = 75 ]] || exit 1
  [[ $(grep -c '^cleanup_status=0$' "$E/docker-forced/docker-probe-cleanup.log") = 1 ]] || exit 1
  export TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1
  for attempt in 1 2;do run "option-a-docker-$attempt" pnpm --filter @rooqx-pay/core exec vitest run --config vitest.config.ts --project integration test/integration/rqxp042-recovery/recovery.test.ts;done
  run official-full-integration pnpm test:integration
else
  : "${RQXP042_PG_BIN:?verified native PostgreSQL 16 bin}"
  : "${RQXP042_PG_SHARE:?verified native PostgreSQL 16 share}"
  "$RQXP042_PG_BIN/postgres" --version | grep -E 'PostgreSQL\) 16\.' || exit 77
  for attempt in 1 2;do run "option-a-native-$attempt" pnpm --filter @rooqx-pay/core exec vitest run --config ../../apps/playground/test/native-core.config.mjs test/integration/rqxp042-recovery/recovery.test.ts;done
fi
# The frozen original zero-settlement control is independent of the new binding.
if [[ -n ${RQXP042_PG_BIN:-} && -n ${RQXP042_PG_SHARE:-} ]];then
  run original-installed-pending env RQXP042_EVIDENCE="$E/original-pending" bash apps/playground/test/run-native.sh
else echo "Native PostgreSQL bins needed for frozen installed-pending script; separate from new Docker suite" | tee "$E/original-installed-pending.blocked";bad=1
fi
run diff-check git diff --check 35a554c2b9937d8f9120c4ac53a5db240277c651 HEAD
run clean-status git status --porcelain
test -z "$(cat "$E/clean-status.log")" || bad=1
exit "$bad"
