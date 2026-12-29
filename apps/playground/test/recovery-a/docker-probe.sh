#!/usr/bin/env bash
# Actual isolated Docker loopback probe. No global cleanup or full inspect.
set -euo pipefail
umask 077
mkdir -p "${1:?private evidence directory}"
E="$(realpath "$1")"
mode="${2:-normal}"
[[ "$mode" = normal || "$mode" = forced-early ]] || exit 2
mkdir -p "$E"
marker="rqxp042-recovery-probe-$(node -p 'require("node:crypto").randomUUID()')"
cid=""
volumes=()
recorded=0
capture_volumes(){
  local mounts
  # Only this fixture's volume names, never inspect environment or credentials.
  mounts=$(docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}' "$cid") || return 1
  mapfile -t volumes < <(printf '%s\n' "$mounts" | sed '/^$/d')
  (("${#volumes[@]}" > 0)) || { echo "postgres probe has no recorded volumes";return 1; }
  for volume in "${volumes[@]}";do
    [[ "$volume" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || return 1
    printf 'probe-volume=%s\n' "$volume"
  done
  recorded=1
}
cleanup(){
  local prior=$? failed=0 found remaining allvols
  trap - EXIT
  {
    echo "probe=$marker exit=$prior"
    # Also recover the exact label/name if docker run failed after creation.
    if ! found=$(docker ps -aq --no-trunc --filter "label=rqxp.fixture=$marker" --filter "name=^/$marker$"); then
      echo "cannot confirm owned container";failed=1
    elif [[ -n "$found" ]]; then
      if [[ -n "$cid" && "$cid" != "$found" ]]; then
        # Exact full ID and unique label: never delete an unrelated container.
        echo "owned container identity mismatch";failed=1
      else
        [[ -n "$cid" ]] || cid="$found"
        if (( ! recorded ));then capture_volumes || failed=1;fi
        docker rm -fv "$cid" || failed=1
      fi
    elif [[ -n "$cid" ]];then
      echo "probe container vanished before cleanup";failed=1
    fi
    if ! remaining=$(docker ps -aq --no-trunc --filter "label=rqxp.fixture=$marker" --filter "name=^/$marker$");then
      echo "cannot verify container absence";failed=1
    elif [[ -n "$remaining" ]];then
      echo "owned container remains";failed=1
    else echo "owned container absent";fi
    if ! allvols=$(docker volume ls --format '{{.Name}}');then
      echo "cannot verify volume absence";failed=1
    else
      for volume in "${volumes[@]}";do
        if grep -Fxq "$volume" <<< "$allvols";then echo "probe volume REMAINS: $volume";failed=1
        else echo "probe volume absent: $volume";fi
      done
    fi
    echo "cleanup_status=$failed"
  } >> "$E/docker-probe-cleanup.log" 2>&1
  if (( failed ));then echo "Docker probe cleanup FAILED: see cleanup log" >&2;exit 1;fi
  exit "$prior"
}
trap cleanup EXIT
# Route normal termination through the same cleanup. SIGKILL is not trappable.
trap 'exit 130' INT
trap 'exit 143' TERM
password=$(openssl rand -hex 24)
cid=$(docker run -d --name "$marker" --label "rqxp.fixture=$marker" -e "POSTGRES_PASSWORD=$password" -p 127.0.0.1::5432 postgres:16) || exit 77
printf 'probe-container=%s\n' "$cid" > "$E/docker-probe-identity.log"
capture_volumes >> "$E/docker-probe-identity.log"
if [[ "$mode" = forced-early ]];then
  echo "Forced early exit after recorded identity and before loopback" > "$E/docker-probe-forced.log"
  exit 75
fi
port=$(docker port "$cid" 5432/tcp | sed -n 's/^127\.0\.0\.1://p')
[[ "$port" =~ ^[0-9]+$ ]] || exit 77
ready=0
for i in {1..60};do
  if docker exec "$cid" pg_isready -q -h 127.0.0.1;then ready=1;break;fi
  sleep 1
done
[[ "$ready" = 1 ]] || exit 77
(cd packages/core && RQXP_PROBE_PORT="$port" RQXP_PROBE_PASSWORD="$password" node --input-type=module - <<'JS'
import {Client} from "pg";
import assert from "node:assert/strict";
const c=new Client({host:"127.0.0.1",port:Number(process.env.RQXP_PROBE_PORT),user:"postgres",password:process.env.RQXP_PROBE_PASSWORD});
try{await c.connect();const r=await c.query("SHOW server_version_num");assert.match(r.rows[0].server_version_num,/^16\d{4}$/);console.log("Confirmed official PostgreSQL 16 loopback");} finally{await c.end();}
JS
) > "$E/docker-loopback.log" 2>&1 || exit 77
unset password
