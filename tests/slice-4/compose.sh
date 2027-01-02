#!/usr/bin/env bash
# Exercise the real Compose configuration from a private archived checkout.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/../.." && pwd -P)
source "$root/tests/slice-4/compose-assertions.sh"
command -v docker >/dev/null && docker info >/dev/null && docker compose version >/dev/null || { echo 'BLOCKED: Docker/Compose daemon unavailable'; exit 77; }
work=$(mktemp -d /tmp/rqxp045-compose-XXXXXXXX)
project="rqxp045$(basename "$work" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9' | tail -c 8)"
runtime_verified=0
compose_ready=0
compose=(docker compose --project-name "$project" --project-directory "$work/source" -f "$work/source/compose.yaml")

cleanup(){
  local rc=$? cleanup_rc=0 containers volumes networks images
  trap - EXIT
  if [[ $compose_ready == 1 ]]; then
    "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || cleanup_rc=1
  fi
  containers=$(docker ps -aq --filter "label=com.docker.compose.project=$project") || cleanup_rc=1
  volumes=$(docker volume ls -q --filter "label=com.docker.compose.project=$project") || cleanup_rc=1
  networks=$(docker network ls -q --filter "label=com.docker.compose.project=$project") || cleanup_rc=1
  [[ -z $containers && -z $volumes && -z $networks ]] || cleanup_rc=1
  # Only this unique project's build tag is removed, never shared base images.
  images=$(docker image ls -q --filter "reference=$project-standalone:latest") || cleanup_rc=1
  if [[ -n $images ]]; then docker image rm "$project-standalone" >/dev/null 2>&1 || cleanup_rc=1; fi
  images=$(docker image ls -q --filter "reference=$project-standalone:latest") || cleanup_rc=1
  [[ -z $images ]] || cleanup_rc=1
  rm -rf -- "$work" || cleanup_rc=1
  [[ ! -e $work ]] || cleanup_rc=1
  if [[ $cleanup_rc != 0 ]]; then echo COMPOSE_CLEANUP_FAILED; exit 2; fi
  echo COMPOSE_CLEANUP_OK
  # Print the final positive receipt only after every assertion and cleanup.
  if [[ $rc == 0 ]]; then
    if [[ ${runtime_verified:-0} == 1 ]]; then echo COMPOSE_REAL_PG16_NONROOT_DISABLED_API_OK
    else echo COMPOSE_INCOMPLETE >&2; rc=1; fi
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
marker="RQXP045_PRIVATE_$(openssl rand -hex 16)"
mkdir "$work/source"
git -C "$root" archive HEAD | tar -x -C "$work/source"
printf '%s\n' "$marker" > "$work/source/apps/standalone/src/.env.private"
printf '%s\n' "$marker" > "$work/source/apps/standalone/src/synthetic.key"
read -r PORT POSTGRES_PORT < <(python3 -E - <<'PY'
import socket
with socket.socket() as a, socket.socket() as b:
 a.bind(('127.0.0.1',0));b.bind(('127.0.0.1',0))
 print(a.getsockname()[1],b.getsockname()[1])
PY
)
export PORT POSTGRES_PORT
export POSTGRES_USER=rqxp045 POSTGRES_DB=rqxp045 POSTGRES_PASSWORD
POSTGRES_PASSWORD=$(openssl rand -hex 24)
export RQXP_ADMIN_MODE=disabled RQXP_APP_ORIGIN="http://127.0.0.1:$PORT"
export DATABASE_URL="" RQXP_PROJECT_ID="" RQXP_INSTALLATION_ID="" RQXP_READINESS_NONCE="" ROOQX_ADMIN_SECRET=""
export STRIPE_SECRET_KEY="$marker" UNRELATED_PRIVATE="$marker"
compose_ready=1
"${compose[@]}" config --format json > "$work/config.json"
python3 -E - "$work/config.json" "$marker" "${RQXP045_NEGATIVE:-}" <<'PY'
import json,sys
obj=json.load(open(sys.argv[1]))
# Mutate the observed projection only to prove the allowlist assertion detects a leak.
if sys.argv[3]=='compose': obj['services']['postgres']['environment']['UNRELATED_PRIVATE']=sys.argv[2]
assert set(obj['services']['postgres']['environment'])=={'POSTGRES_USER','POSTGRES_PASSWORD','POSTGRES_DB'}, 'COMPOSE_RENDERED_PG_ENV_ALLOWLIST_VIOLATION'
assert sys.argv[2] not in json.dumps(obj)
print('COMPOSE_RENDERED_ENV_ALLOWLIST_OK')
PY
"${compose[@]}" up --build -d --wait --wait-timeout 180
compose_capture_container_ids
printf 'COMPOSE_CONTAINER_IDS_VALID postgres=%s standalone=%s\n' "$pg" "$app"
docker inspect --format '{{json .Config.Env}}' "$pg" > "$work/pg-env.json"
docker inspect --format '{{json .Config.Env}}' "$app" > "$work/app-env.json"
python3 -E - "$work/pg-env.json" "$work/app-env.json" "$marker" <<'PY'
import json,sys
pg,app=(json.load(open(p)) for p in sys.argv[1:3])
assert {s.split('=',1)[0] for s in pg if s.startswith('POSTGRES_')}=={'POSTGRES_USER','POSTGRES_PASSWORD','POSTGRES_DB'}
assert all(sys.argv[3] not in x for x in pg+app)
for name in ('STRIPE_SECRET_KEY','UNRELATED_PRIVATE','ROOQX_ADMIN_SECRET','DATABASE_URL'):
 assert all(not x.startswith(name+'=') for x in pg)
print('COMPOSE_RUNTIME_ENV_ALLOWLIST_OK')
PY
"${compose[@]}" exec -T postgres psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc 'SHOW server_version_num' | grep -E '^16[0-9]{4}$'
compose_assert_runtime_files "$app" "$work" "$marker"
image=$(docker inspect --format '{{.Image}}' "$app")
[[ $image =~ ^sha256:[0-9a-f]{64}$ ]]
docker history --no-trunc --format '{{.CreatedBy}}' "$image" > "$work/history"
compose_expect_no_match "$work/history-scan" 'image history sentinel' grep -aF -- "$marker" "$work/history"
echo COMPOSE_IMAGE_HISTORY_SENTINEL_ABSENT
# Check actual final image layers too, including files removed in later layers.
docker image save -o "$work/image.tar" "$image"
python3 -E - "$work/image.tar" "$marker" <<'PY'
import json, sys, tarfile
marker=sys.argv[2].encode()
with tarfile.open(sys.argv[1]) as image:
 manifest=json.load(image.extractfile('manifest.json'))
 assert len(manifest)==1 and manifest[0]['Layers']
 for name in manifest[0]['Layers']:
  with tarfile.open(fileobj=image.extractfile(name),mode='r|*') as layer:
   for member in layer:
    if not member.isfile(): continue
    f=layer.extractfile(member);tail=b''
    while chunk:=f.read(1024*1024):
     assert marker not in tail+chunk, 'synthetic marker leaked in final image layer'
     tail=(tail+chunk)[-(len(marker)-1):]
print('COMPOSE_IMAGE_LAYER_SENTINEL_ABSENT')
PY
curl -fsS "$RQXP_APP_ORIGIN/healthz" | python3 -E -c 'import json,sys;assert json.load(sys.stdin)=={"status":"ok"}'
echo COMPOSE_HEALTH_OK
denied_status=$(curl -sS -o "$work/denied" -w '%{http_code}' "$RQXP_APP_ORIGIN/api/pay/admin/session")
test "$denied_status" = 403
compose_expect_no_match "$work/denied-scan" 'denied response sentinel' grep -aF -- "$marker" "$work/denied"
echo COMPOSE_DISABLED_ADMIN_403_SENTINEL_ABSENT
runtime_verified=1
