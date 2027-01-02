#!/usr/bin/env bash
# Pure control-behavior regression. These doubles are not Docker/runtime evidence.
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd -P)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
# shellcheck source=compose-assertions.sh
source "$root/compose-assertions.sh"
work=$fixture
marker=synthetic-marker
valid_pg=$(printf 'a%.0s' {1..64})
valid_app=$(printf 'b%.0s' {1..64})
compose=(fixture_compose)
fixture_compose(){
  case "$3" in
    postgres) [[ $scenario != postgres_failure ]] || return 2; printf '%s\n' "${pg_value:-$valid_pg}";;
    standalone) [[ $scenario != app_failure ]] || return 2; printf '%s\n' "${app_value:-$valid_app}";;
    *) return 2;;
  esac
}
docker(){
  if [[ $1 == exec && $2 == -i && $4 == node ]]; then
    case "$scenario" in
      link_error) echo COMPOSE_LINK_COVERAGE_FAILED >&2; return 1;;
      link_no_receipt) return 0;;
      *) echo 'COMPOSE_LINK_COVERAGE_OK files=2 valid=1 dangling=1'; return 0;;
    esac
  fi
  case "$3" in
    id)
      case "$scenario" in
        root) echo 0;;
        invalid_uid) echo 'not-a-uid';;
        missing_uid) :;;
        uid_failure) return 2;;
        valid_uid_failure) echo 1000; return 2;;
        *) echo 1000;;
      esac;;
    sh)
      case "$5" in
        find*)
          case "$scenario" in
            find_failure) return 2;;
            forbidden_file) echo /app/synthetic.key;;
          esac;;
        grep*)
          case "$scenario" in
            marker_match) echo /app/leaked.txt; echo COMPOSE_GREP_STATUS=0; return 0;;
            grep_error) echo COMPOSE_GREP_STATUS=2; return 2;;
            inconsistent_grep) echo /app/leaked.txt; echo COMPOSE_GREP_STATUS=1; return 1;;
            empty_match) echo COMPOSE_GREP_STATUS=0; return 0;;
            docker_error_one) echo 'Docker exec error' >&2; return 1;;
            silent_exec_error) return 1;;
            grep_warning) echo COMPOSE_GREP_STATUS=1; echo 'scan warning' >&2; return 1;;
            *) echo COMPOSE_GREP_STATUS=1; return 1;;
          esac;;
        *) return 2;;
      esac;;
    *) return 2;;
  esac
}
count=0
test_control(){
  local expected=$1 label=$2; shift 2
  local rc=0
  # Calling in an OR-list disables errexit inside the function. The production
  # assertions must explicitly fail, independent of Bash's conditional rules.
  "$@" > "$fixture/control.stdout" 2> "$fixture/control.stderr" || rc=$?
  if [[ $rc != "$expected" ]]; then
    printf 'FAIL %s expected=%s actual=%s\n' "$label" "$expected" "$rc"
    cat "$fixture/control.stderr"; return 1
  fi
  printf 'PASS %s status=%s\n' "$label" "$rc"
  count=$((count+1))
}
scenario=clean
test_control 0 distinct-container-ids compose_capture_container_ids
scenario=postgres_failure
test_control 1 postgres-command-failed compose_capture_container_ids
scenario=app_failure
test_control 1 standalone-command-failed compose_capture_container_ids
scenario=clean
pg_value='invalid'
test_control 1 invalid-postgres-id compose_capture_container_ids
unset pg_value
app_value='invalid'
test_control 1 invalid-standalone-id compose_capture_container_ids
app_value=$valid_pg
test_control 1 duplicate-container-id compose_capture_container_ids
unset app_value
compose_capture_container_ids
for scenario in clean root invalid_uid missing_uid uid_failure valid_uid_failure find_failure forbidden_file marker_match grep_error inconsistent_grep empty_match docker_error_one silent_exec_error grep_warning link_error link_no_receipt; do
  expected=1; [[ $scenario != clean ]] || expected=0
  test_control "$expected" "runtime-$scenario" compose_assert_runtime_files "$app" "$work" "$marker"
done
scenario=clean
test_control 1 unavailable-scan-output compose_expect_no_match "$fixture/absent-dir/scan" local grep -F -- "$marker" "$fixture/control.stdout"
for observation in history denied; do
  printf 'safe text\n' > "$fixture/$observation"
  test_control 0 "$observation-clean" compose_expect_no_match "$fixture/scan" "$observation" grep -aF -- "$marker" "$fixture/$observation"
  printf '%s\n' "$marker" > "$fixture/$observation"
  test_control 1 "$observation-match" compose_expect_no_match "$fixture/scan" "$observation" grep -aF -- "$marker" "$fixture/$observation"
  rm "$fixture/$observation"
  test_control 1 "$observation-read-error" compose_expect_no_match "$fixture/scan" "$observation" grep -aF -- "$marker" "$fixture/$observation"
done
printf '%s\n' 'AssertionError: COMPOSE_RENDERED_PG_ENV_ALLOWLIST_VIOLATION' COMPOSE_CLEANUP_OK > "$fixture/negative"
test_control 0 expected-negative-with-cleanup compose_assert_negative_result 1 "$fixture/negative"
test_control 1 wrong-negative-status compose_assert_negative_result 2 "$fixture/negative"
printf '%s\n' 'AssertionError: unrelated' COMPOSE_CLEANUP_OK > "$fixture/negative"
test_control 1 unrelated-negative compose_assert_negative_result 1 "$fixture/negative"
printf '%s\n' 'AssertionError: COMPOSE_RENDERED_PG_ENV_ALLOWLIST_VIOLATION' COMPOSE_CLEANUP_FAILED > "$fixture/negative"
test_control 1 negative-without-cleanup compose_assert_negative_result 1 "$fixture/negative"
printf '%s\n' 'AssertionError: COMPOSE_RENDERED_PG_ENV_ALLOWLIST_VIOLATION' COMPOSE_CLEANUP_OK COMPOSE_REAL_PG16_NONROOT_DISABLED_API_OK > "$fixture/negative"
test_control 1 negative-with-false-positive compose_assert_negative_result 1 "$fixture/negative"
# Real disposable filesystem controls are additional to the command doubles.
tree="$fixture/tree"
mkdir -p "$tree/physical"
printf '%s\n' harmless > "$tree/physical/record"
ln -s physical "$tree/alias"
ln -s physical/absent "$tree/dangling"
actual_links(){ compose_verify_link_coverage "$fixture" node --input-type=module - "$tree" < "$compose_link_program"; }
actual_scan(){ compose_verify_physical_scan "$fixture" sh -c "$compose_grep_program" sh "$marker" "$tree"; }
test_control 0 actual-dangling-and-internal-link-coverage actual_links
test_control 0 actual-clean-with-dangling-link actual_scan
printf '%s\n' "$marker" > "$tree/physical/record"
test_control 1 actual-marker-in-physical-internal-target actual_scan
printf '%s\n' harmless > "$tree/physical/record"
printf '%s\n' "$marker" > "$fixture/outside"
ln -s "$fixture/outside" "$tree/escape"
test_control 1 actual-readable-escaping-link actual_links
rm "$tree/escape"
ln -s loop "$tree/loop"
test_control 1 actual-loop-link-error actual_links
rm "$tree/loop"
rm -r "$tree"
test_control 1 actual-missing-root-link-error actual_links
test_control 1 actual-missing-root-scan-error actual_scan
printf 'COMPOSE_ASSERTION_CONTROLS_PASS %s\n' "$count"
