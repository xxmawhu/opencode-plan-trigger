#!/usr/bin/env bash
# Verifies the published npm package shape loads in OpenCode host generations
# with zero load warnings and exactly one activation per process.
#
# Usage: tests/verify-plugin-contract.sh [rounds]
# Environment: V1_BIN (default opencode), V2_BIN (default .var/opencode-v2/opencode)
set -euo pipefail

# The host resolves its config dir from XDG_CONFIG_HOME first and only then from
# HOME; an inherited XDG_CONFIG_HOME (e.g. an agent session sandbox) silently
# points the run at a foreign config tree, so the "isolated HOME" below would
# test someone else's installed library instead of this package (issue
# 0daf3f85). Clear both XDG variables before anything else is computed.
unset XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME || true

PROJECT_DIR="$(cd -- "$(dirname -- "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
ROUNDS="${1:-3}"
V1_BIN="${V1_BIN:-opencode}"
V2_BIN="${V2_BIN:-$PROJECT_DIR/.var/opencode-v2/opencode}"
WORK="$PROJECT_DIR/tests/.tmp-plugin-contract.$$"
PKG="$WORK/pkg"
# The v2 host resolves a package name in `plugins` relative to the cache dir
# under HOME. Keeping HOME inside the extracted package makes that resolution
# land on the packed package (its own package.json exports) instead of the
# repository root, which is also a package with the same name while tests run
# under tests/.tmp*/ (Node/Bun self-reference).
HOME_DIR="$PKG/home"
CFG="$HOME_DIR/.config/opencode"
PROJECT_WORK="$WORK/project"
LOG="$HOME_DIR/.local/state/opencode-plan-trigger/plan-trigger.log"
EXPECTED_ENTRY="file://$PKG/plugin/plan-trigger.js"
FAILED=0
HOSTS_RUN=0
HOSTS_SKIPPED=""

cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

fail() {
  printf '❌ %s\n' "$1"
  FAILED=1
}

loaded_count() {
  if [[ -f "$LOG" ]]; then grep -c 'plan-trigger loaded' "$LOG" || true; else printf '0'; fi
}

# Guard against a foreign entry being loaded instead of the extracted package:
# every loading-plugin entry naming plan-trigger must come from $PKG, and at
# least one gated run must name the package export from the tarball.
check_entry() {
  local label="$1" logfile="$2" foreign entry
  foreign="$(grep -E 'msg="loading plugin"|message="loading plugin"' "$logfile" 2>/dev/null \
    | grep 'plan-trigger' \
    | grep -v -F -- "entrypoint=$EXPECTED_ENTRY" || true)"
  [[ -z "$foreign" ]] || fail "$label 加载了包外入口（隔离失效）：$(printf '%s' "$foreign" | head -1)"
  entry="$(grep -E 'msg="loading plugin"|message="loading plugin"' "$logfile" 2>/dev/null \
    | grep -F -- "entrypoint=$EXPECTED_ENTRY" | head -1 || true)"
  [[ -n "$entry" ]] || fail "$label 未从打包入口加载插件（期望 $EXPECTED_ENTRY）"
}

run_case() {
  local label="$1" round="$2" logfile="$3"
  shift 3
  local before after load_fail activations
  before="$(loaded_count)"
  ( cd "$PROJECT_WORK" && timeout 120 env -i PATH="$PATH" HOME="$HOME_DIR" "$@" ) >"$logfile" 2>&1 || true
  check_entry "$label" "$logfile"
  load_fail="$(grep -c 'failed to load plugin' "$logfile" || true)"
  after="$(loaded_count)"
  activations=$((after - before))
  [[ "$load_fail" -eq 0 ]] || fail "$label 第${round}轮 failed to load plugin=$load_fail"
  [[ "$activations" -eq 1 ]] || fail "$label 第${round}轮 激活数=$activations（应为 1）"
  printf 'PASS: %s 第%s轮 零告警 激活=%s\n' "$label" "$round" "$activations"
}

# Pack the package exactly as it will be published, then extract that tarball
# and register it in opencode.json by package name. This exercises the npm
# package files and exports path, not the repository tree.
mkdir -p "$PKG" "$PROJECT_WORK/plan" "$CFG"
TARBALL="$(cd "$PROJECT_DIR" && npm pack --silent --pack-destination "$WORK")"
TARBALL="$WORK/$TARBALL"
[[ -f "$TARBALL" ]] || { printf '❌ npm pack 未生成 tarball\n'; exit 1; }
tar -xzf "$TARBALL" --strip-components=1 -C "$PKG"
printf '{\n  "plugins": ["opencode-plan-trigger"]\n}\n' >"$CFG/opencode.json"

[[ -f "$PKG/plugin/plan-trigger.js" ]] || fail "包内缺少插件入口"
[[ -f "$PKG/plan-trigger-lib/index.mjs" ]] || fail "包内缺少共享库"

if [[ -x "$V2_BIN" ]]; then
  HOSTS_RUN=$((HOSTS_RUN + 1))
  for round in $(seq 1 "$ROUNDS"); do
    run_case "v2" "$round" "$WORK/v2-$round.log" \
      "$V2_BIN" --standalone --print-logs --log-level debug debug agents
  done
else
  HOSTS_SKIPPED+=" v2"
  printf 'SKIP: v2 宿主 %s 不可执行\n' "$V2_BIN"
fi

# `opencode debug info` is a v1-only subcommand: a v2 host rejects it, so the
# entry assertion may only run when that host answers it. Without this guard a
# v2-only machine reports "entry missing" instead of "no v1 host" (issue 3a014eb2).
V1_READY=0
if [[ -x "$V1_BIN" ]] && env -i PATH="$PATH" HOME="$HOME_DIR" "$V1_BIN" debug info >/dev/null 2>&1; then
  V1_READY=1
fi

if [[ "$V1_READY" -eq 1 ]]; then
  HOSTS_RUN=$((HOSTS_RUN + 1))
  if ! env -i PATH="$PATH" HOME="$HOME_DIR" "$V1_BIN" debug info 2>/dev/null | grep -q 'opencode-plan-trigger'; then
    fail "v1 debug info 未列出 opencode-plan-trigger 包（宿主支持 debug info，说明入口未加载）"
  fi
  for round in $(seq 1 "$ROUNDS"); do
    run_case "v1" "$round" "$WORK/v1-$round.log" \
      "$V1_BIN" run hi --model nonexistent/nonexistent --print-logs --log-level DEBUG
  done
else
  HOSTS_SKIPPED+=" v1"
  printf 'SKIP: v1 宿主 %s 不可执行或不支持 debug info\n' "$V1_BIN"
fi

if [[ "$HOSTS_RUN" -eq 0 ]]; then
  printf '\n无可用宿主（v1 与 v2 均跳过），契约未验收%s\n' "$HOSTS_SKIPPED"
  exit 1
fi

if [[ "$FAILED" -ne 0 ]]; then
  printf '\n契约验收失败\n'
  exit 1
fi
printf '\n契约验收通过（%s 个宿主各 %s 轮；跳过:%s）\n' "$HOSTS_RUN" "$ROUNDS" "${HOSTS_SKIPPED:- 无}"
