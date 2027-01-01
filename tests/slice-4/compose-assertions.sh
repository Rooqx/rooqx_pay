#!/usr/bin/env bash
# Shared fail-closed observations for the actual Compose lane and its controls.
compose_assertion_failed(){
  printf 'COMPOSE_ASSERTION_FAILED: %s\n' "$1" >&2
  return 1
}

# Each service must identify exactly one distinct real container. A failed ps
# must not be mistaken for a container, even if it emitted partial output.
compose_capture_container_ids(){
  pg=$("${compose[@]}" ps -q postgres) || { compose_assertion_failed 'postgres container lookup failed'; return 1; }
  app=$("${compose[@]}" ps -q standalone) || { compose_assertion_failed 'standalone container lookup failed'; return 1; }
  if [[ ! $pg =~ ^[0-9a-f]{64}$ || ! $app =~ ^[0-9a-f]{64}$ || $pg == "$app" ]]; then
    compose_assertion_failed 'invalid or duplicate container IDs'; return 1
  fi
}

# A correct search must actually exit 1 (no match), not 0 (match) or 2/error.
# Check the complete captured stream rather than ignoring partial output.
compose_expect_no_match(){
  local output=$1 description=$2 rc=0; shift 2
  if "$@" > "$output"; then rc=0; else rc=$?; fi
  if [[ $rc != 1 || ! -f $output || -s $output ]]; then
    compose_assertion_failed "$description search did not prove absence"; return 1
  fi
}

compose_assert_runtime_files(){
  local container=$1 output_dir=$2 sentinel=$3 uid
  uid=$(docker exec "$container" id -u) || { compose_assertion_failed 'UID command failed'; return 1; }
  if [[ ! $uid =~ ^[1-9][0-9]*$ ]]; then
    compose_assertion_failed 'UID must be a numeric nonzero value'; return 1
  fi
  if ! docker exec "$container" sh -c 'find /app -type f \( -name ".env*" -o -name "*.key" -o -name "*.map" \) -print -quit' > "$output_dir/find"; then
    compose_assertion_failed 'runtime file listing failed'; return 1
  fi
  if [[ ! -f $output_dir/find || -s $output_dir/find ]]; then
    compose_assertion_failed 'runtime forbidden file present'; return 1
  fi
  compose_expect_no_match "$output_dir/scan" 'runtime sentinel' \
    docker exec "$container" sh -c 'grep -aR -l -- "$1" /app' sh "$sentinel" || return 1
  printf 'COMPOSE_RUNTIME_NONROOT_UID=%s\n' "$uid"
  echo COMPOSE_RUNTIME_FILE_AND_MARKER_SCANS_OK
}

# A negative control is valid only for the intended assertion, with completed
# scoped cleanup and no success receipt. A generic command failure is not proof.
compose_assert_negative_result(){
  local rc=$1 log=$2
  if [[ $rc != 1 || ! -f $log ]]; then
    compose_assertion_failed 'unexpected negative exit'; return 1
  fi
  grep -Fxq 'AssertionError: COMPOSE_RENDERED_PG_ENV_ALLOWLIST_VIOLATION' "$log" || { compose_assertion_failed 'expected negative assertion absent'; return 1; }
  grep -Fxq 'COMPOSE_CLEANUP_OK' "$log" || { compose_assertion_failed 'negative cleanup absent'; return 1; }
  compose_expect_no_match "$log.scan" 'negative cleanup failure' grep -F -- 'COMPOSE_CLEANUP_FAILED' "$log" || return 1
  compose_expect_no_match "$log.scan" 'negative success' grep -F -- 'COMPOSE_REAL_PG16_NONROOT_DISABLED_API_OK' "$log" || return 1
  rm -f -- "$log.scan" || return 1
}
