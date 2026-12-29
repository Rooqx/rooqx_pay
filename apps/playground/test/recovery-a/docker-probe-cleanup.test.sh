#!/usr/bin/env bash
# Shell control-flow test ONLY. This cannot qualify Docker, its volumes or
# loopback. Real normal/forced probes are mandatory when Docker is available.
set -euo pipefail
cd "$(dirname "$0")/../../../.."
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
mkdir "$root/bin"
export REAL_NODE="$(command -v node)"
cat > "$root/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -eu
: "${MOCK_STATE:?}"
case "$1" in
  run) touch "$MOCK_STATE/container" "$MOCK_STATE/anon";printf 'fixture-container\n';;
  inspect) test -f "$MOCK_STATE/container";test "$2" = --format;printf 'fixture-anonymous-volume\n';;
  port) printf '127.0.0.1:30429\n';;
  exec) test -f "$MOCK_STATE/container";;
  ps)
    [[ "$*" = *'--filter label=rqxp.fixture=rqxp042-recovery-probe-'* && "$*" = *'--filter name=^/rqxp042-recovery-probe-'* ]]
    if [[ -f "$MOCK_STATE/container" ]];then printf 'fixture-container\n';fi;;
  rm)
    [[ "$2" = -fv && "$3" = fixture-container ]]
    rm "$MOCK_STATE/container"
    [[ ${MOCK_KEEP_VOLUME:-0} = 1 ]] || rm "$MOCK_STATE/anon"
    printf 'fixture-container\n';;
  volume)
    [[ "$2" = ls && "$3" = --format ]]
    printf 'unrelated-volume\n'
    if [[ -f "$MOCK_STATE/anon" ]];then printf 'fixture-anonymous-volume\n';fi;;
  *) echo "unexpected docker command" >&2;exit 99;;
esac
MOCK
cat > "$root/bin/node" <<'MOCK'
#!/usr/bin/env bash
if [[ "$1" = -p ]];then exec "$REAL_NODE" "$@";fi
# Do NOT say PostgreSQL was exercised. This substitutes only the loopback
# response so we can exercise the shell's ordinary exit path without Docker.
cat >/dev/null
echo "SIMULATED loopback result; not database or Docker evidence"
MOCK
chmod +x "$root/bin/"*
export PATH="$root/bin:$PATH"
for case in normal forced-early retained-volume;do
  export MOCK_STATE="$root/$case-state";mkdir "$MOCK_STATE"
  export MOCK_KEEP_VOLUME=0
  mode="$case";expected=0
  if [[ "$case" = forced-early ]];then expected=75;fi
  if [[ "$case" = retained-volume ]];then mode=normal;export MOCK_KEEP_VOLUME=1;expected=1;fi
  rc=0
  bash apps/playground/test/recovery-a/docker-probe.sh "$root/$case" "$mode" || rc=$?
  [[ "$rc" = "$expected" ]]
  [[ ! -f "$MOCK_STATE/container" ]]
  grep -q '^probe-volume=fixture-anonymous-volume$' "$root/$case/docker-probe-identity.log"
  grep -q '^owned container absent$' "$root/$case/docker-probe-cleanup.log"
  if [[ "$case" = retained-volume ]];then
    [[ -f "$MOCK_STATE/anon" ]];grep -q '^probe volume REMAINS: fixture-anonymous-volume$' "$root/$case/docker-probe-cleanup.log";grep -q '^cleanup_status=1$' "$root/$case/docker-probe-cleanup.log"
  else
    [[ ! -f "$MOCK_STATE/anon" ]];grep -q '^probe volume absent: fixture-anonymous-volume$' "$root/$case/docker-probe-cleanup.log";grep -q '^cleanup_status=0$' "$root/$case/docker-probe-cleanup.log"
  fi
  echo "SIMULATED lifecycle contract $case rc=$rc passed"
done
