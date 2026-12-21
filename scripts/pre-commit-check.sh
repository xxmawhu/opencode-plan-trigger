#!/usr/bin/env bash
# Local pre-commit hook: syntax checks without external dependencies.
#
# `--contract` adds the behavioural gates that a syntax check cannot cover:
#   * tests/entry-shape.mjs          the real entry shape loads (issue 0daf3f85 P0)
#   * tests/verify-plugin-contract.sh  host load path stays warning-free (P0)
set -uo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
LOG_DIR="$PROJECT_DIR/log"
LOG_FILE="$LOG_DIR/pre-commit-check.$(date +%Y%m%d).log"
MODE="syntax"
[[ "${1:-}" = "--contract" ]] && MODE="contract"

record() { printf '[%s] [%s] [stage:%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" "$MODE" "$2" >>"$LOG_FILE"; }

check_file() {
  local file="$1"
  case "$file" in
    *.mjs|*.js)
      command -v node >/dev/null 2>&1 || return 0
      if node --check "$file" >>"$LOG_FILE" 2>&1; then
        record INFO "$file"
      else
        record ERROR "$file"
        return 1
      fi
      ;;
    *.sh)
      if bash -n "$file" >>"$LOG_FILE" 2>&1; then
        record INFO "$file"
      else
        record ERROR "$file"
        return 1
      fi
      ;;
  esac
}

# Entry shape and host load path. Both are already warning-free on success, so
# only failures are written to the log.
run_contract() {
  local status=0
  if node "$PROJECT_DIR/tests/entry-shape.mjs" >>"$LOG_FILE" 2>&1; then
    record INFO "entry-shape"
  else
    record ERROR "entry-shape"
    status=1
  fi
  if node "$PROJECT_DIR/tests/package-manifest.mjs" >>"$LOG_FILE" 2>&1; then
    record INFO "package-manifest"
  else
    record ERROR "package-manifest"
    status=1
  fi
  if bash "$PROJECT_DIR/tests/verify-plugin-contract.sh" 1 >>"$LOG_FILE" 2>&1; then
    record INFO "verify-plugin-contract"
  else
    record ERROR "verify-plugin-contract"
    status=1
  fi
  return "$status"
}

main() {
  local file status=0
  mkdir -p "$LOG_DIR"
  for file in "$@"; do
    [ -f "$file" ] || continue
    check_file "$file" || status=1
  done
  [[ "$MODE" = "contract" ]] && { run_contract || status=1; }
  if [ "$status" -ne 0 ]; then
    echo "❌ syntax/contract check（详见 log/pre-commit-check.$(date +%Y%m%d).log）"
  fi
  return "$status"
}

main "$@"
