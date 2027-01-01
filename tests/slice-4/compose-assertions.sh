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
  local output=$1 description=$2 rc=0 out_fd err_fd; shift 2
  # Open separately so a failed redirection cannot be interpreted as grep 1.
  exec {out_fd}> "$output" || { compose_assertion_failed "$description output unavailable"; return 1; }
  if ! exec {err_fd}> "$output.stderr"; then
    exec {out_fd}>&-
    compose_assertion_failed "$description error output unavailable"; return 1
  fi
  if "$@" >&"$out_fd" 2>&"$err_fd"; then rc=0; else rc=$?; fi
  exec {out_fd}>&-
  exec {err_fd}>&-
  if [[ $rc != 1 || ! -f $output || -s $output || ! -f $output.stderr || -s $output.stderr ]]; then
    compose_assertion_failed "$description search did not prove absence"; return 1
  fi
}

# A physical recursive walk scans each regular file in /app without following
# nonexistent PNPM links. Existing symlink targets must resolve inside the
# scanned root; a link that escapes, loops or cannot be checked fails closed.
compose_link_program="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/compose-link-coverage.mjs"
compose_grep_program='grep -ar -l -- "$1" "$2"; rc=$?; printf "COMPOSE_GREP_STATUS=%s\n" "$rc"; exit "$rc"'

compose_verify_link_coverage(){
  local output_dir=$1 rc=0 receipt; shift
  if "$@" > "$output_dir/links" 2> "$output_dir/links.stderr"; then rc=0; else rc=$?; fi
  receipt=$(cat "$output_dir/links") || return 1
  if [[ $rc != 0 || ! -f $output_dir/links.stderr || -s $output_dir/links.stderr || ! $receipt =~ ^COMPOSE_LINK_COVERAGE_OK\ files=[1-9][0-9]*\ valid=[0-9]+\ dangling=[0-9]+$ ]]; then
    compose_assertion_failed 'runtime symlink coverage incomplete'; return 1
  fi
  printf '%s\n' "$receipt"
}

compose_verify_physical_scan(){
  local output_dir=$1 rc=0; shift
  if "$@" > "$output_dir/scan" 2> "$output_dir/scan.stderr"; then rc=0; else rc=$?; fi
  # Docker can return 1 without starting grep. Require the exact scanner
  # completion receipt, status 1 and empty diagnostics as well as no match.
  if [[ $rc != 1 || ! -f $output_dir/scan || ! -f $output_dir/scan.stderr || -s $output_dir/scan.stderr ]]; then
    compose_assertion_failed "runtime sentinel search did not prove absence (status $rc)"; return 1
  fi
  if ! printf 'COMPOSE_GREP_STATUS=1\n' | cmp -s - "$output_dir/scan"; then
    compose_assertion_failed 'runtime sentinel receipt missing or contaminated'; return 1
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
  compose_verify_link_coverage "$output_dir" docker exec -i "$container" node --input-type=module - /app < "$compose_link_program" || return 1
  compose_verify_physical_scan "$output_dir" docker exec "$container" sh -c "$compose_grep_program" sh "$sentinel" /app || return 1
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
  local expected_assertion expected_cleanup
  expected_assertion=$(grep -Fx 'AssertionError: COMPOSE_RENDERED_PG_ENV_ALLOWLIST_VIOLATION' "$log") || { compose_assertion_failed 'expected negative assertion absent'; return 1; }
  expected_cleanup=$(grep -Fx 'COMPOSE_CLEANUP_OK' "$log") || { compose_assertion_failed 'negative cleanup absent'; return 1; }
  [[ $expected_assertion == 'AssertionError: COMPOSE_RENDERED_PG_ENV_ALLOWLIST_VIOLATION' && $expected_cleanup == 'COMPOSE_CLEANUP_OK' ]] || { compose_assertion_failed 'duplicate negative receipts'; return 1; }
  compose_expect_no_match "$log.scan" 'negative cleanup failure' grep -F -- 'COMPOSE_CLEANUP_FAILED' "$log" || return 1
  compose_expect_no_match "$log.scan" 'negative success' grep -F -- 'COMPOSE_REAL_PG16_NONROOT_DISABLED_API_OK' "$log" || return 1
  rm -f -- "$log.scan" "$log.scan.stderr" || return 1
}
