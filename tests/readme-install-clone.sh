#!/usr/bin/env bash
# Regression test for issue ddf57d58: the README install section must tell users
# where to fetch the code, over anonymous HTTPS. An SSH remote (git@github.com:
# or ssh://) would fail for users without keys, so it must not appear in the
# user-facing install docs or installer scripts.
# Exit code 0 = all cases pass; 1 = at least one case failed.
set -uo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
HTTPS_CLONE='git clone https://github.com/xxmawhu/opencode-plan-trigger.git'
FAILED=0

check() {
  local label="$1" ok="$2" detail="${3:-}"
  if [[ "$ok" -eq 1 ]]; then
    printf 'PASS: %s\n' "$label"
    return
  fi
  FAILED=1
  printf 'FAIL: %s%s\n' "$label" "${detail:+ -> $detail}"
}

# The clone step must be present verbatim: an SSH remote here would break users
# without keys, which is exactly the defect this test pins down.
check_https_clone() {
  if rg -Fq -- "$HTTPS_CLONE" "$PROJECT_DIR/README.md"; then
    check "README 含 HTTPS 克隆命令" 1
  else
    check "README 含 HTTPS 克隆命令" 0 "$HTTPS_CLONE"
  fi
}

# Same rule for the installer and its scripts: no SSH remotes in user-facing paths.
check_no_ssh_remotes() {
  local hits
  hits="$(rg -n 'git@github|ssh://' \
    "$PROJECT_DIR/README.md" "$PROJECT_DIR/install.sh" "$PROJECT_DIR/scripts" 2>/dev/null || true)"
  if [[ -z "$hits" ]]; then
    check "README/install.sh/scripts 无 SSH 地址" 1
  else
    check "README/install.sh/scripts 无 SSH 地址" 0 "$hits"
  fi
}

main() {
  check_https_clone
  check_no_ssh_remotes
  [[ "$FAILED" -eq 0 ]] || return 1
}

main "$@"
