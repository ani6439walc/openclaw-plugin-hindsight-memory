#!/usr/bin/env bash
#
# End-to-end smoke test for the Hindsight OpenClaw plugin.
#
# What it verifies:
#   1. The tarball installs via OpenClaw's managed npm package path.
#   2. Both runtime SDK dependencies resolve in the installed extension.
#   3. A configured remote endpoint passes config validation and plugins doctor.
#
# The install and configuration live in a temporary OpenClaw state directory.
#
# Usage:
#   ./scripts/smoke-test.sh                # packs a fresh tarball
#   ./scripts/smoke-test.sh <tarball-path> # uses an existing tarball
#
# Requirements: openclaw CLI on PATH, node, npm.
#

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SMOKE_DIR="$(mktemp -d)"
export OPENCLAW_STATE_DIR="$SMOKE_DIR/state"
export OPENCLAW_CONFIG_PATH="$OPENCLAW_STATE_DIR/openclaw.json"
TEST_API_URL="https://hindsight.example.test"

GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
NC='\033[0m'

log() { printf "${GREEN}[smoke-test]${NC} %s\n" "$*"; }
warn() { printf "${YELLOW}[smoke-test]${NC} %s\n" "$*" >&2; }
fail() { printf "${RED}[smoke-test FAIL]${NC} %s\n" "$*" >&2; exit 1; }

require() {
  command -v "$1" >/dev/null 2>&1 || fail "required command not found: $1"
}

trap 'rm -rf "$SMOKE_DIR"' EXIT

# Decide whether a `plugins doctor` run is acceptable.
#   assert_doctor_clean <output> <exit-code> <label>
#
# Diagnostics are the "- <plugin>: <message>" lines under "Diagnostics:".
#
# ANY diagnostic naming this plugin is a failure, whatever its wording. This
# used to match a word list ('fail', 'error', 'not loaded') and that let real
# breakage through: openclaw 2026.9.x blocks a non-bundled plugin's typed hooks
# with
#   - hindsight-memory: typed hook "before_prompt_build" blocked because
#     non-bundled plugins must set ...hooks.allowConversationAccess=true
# which contains none of those words. In that state the plugin still logs
# "agent hooks registered" and doctor still lists it as loaded, so nothing else
# in this script distinguishes it — a build that never recalls or retains would
# have passed as green. Fail closed instead: if a future openclaw release
# starts emitting a genuinely benign hindsight diagnostic, allowlist that exact
# message here, with a comment saying why it is benign.
assert_doctor_clean() {
  local out="$1" rc="$2" label="$3"
  local diags hindsight_diags other_diags
  diags="$(printf '%s\n' "$out" | grep -E '^- ' || true)"

  hindsight_diags="$(printf '%s\n' "$diags" | grep -i 'hindsight' || true)"
  if [[ -n "$hindsight_diags" ]]; then
    printf '%s\n' "$out" >&2
    fail "plugins doctor reported hindsight diagnostics after: $label"
  fi

  # Diagnostics for UNRELATED bundled plugins (e.g. ollama double-registration
  # in clean CI envs) are tolerated while doctor still exits 0. A non-zero exit
  # is only acceptable for the one diagnostic we expect: since openclaw
  # 2026.8.1 the memory "kind" is an exclusive slot, so installing this plugin
  # deselects the bundled `memory-core` and doctor reports that — exiting
  # non-zero even though `plugins.slots.memory = hindsight-memory` is exactly
  # the state we want.
  if [[ $rc -ne 0 ]]; then
    other_diags="$(printf '%s\n' "$diags" \
      | grep -vE '^- memory-core: memory plugin not selected for the memory slot' || true)"
    if [[ -n "$other_diags" ]]; then
      printf '%s\n' "$out" >&2
      fail "openclaw plugins doctor exited non-zero after: $label"
    fi
    warn "  doctor exit $rc is the expected memory-slot deselection notice"
  fi
}

main() {
  require openclaw
  require node
  require npm

  # Pack the tarball unless one was provided.
  if [[ $# -gt 0 && -n "$1" ]]; then
    TARBALL="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
    log "using provided tarball: $TARBALL"
  else
    log "packing plugin tarball…"
    (
      cd "$PLUGIN_DIR"
      npm run build --silent
      npm pack --silent --pack-destination "$SMOKE_DIR" >/dev/null
    )
    local archives=("$SMOKE_DIR"/hindsight-memory-*.tgz)
    TARBALL="${archives[0]}"
    log "packed: $TARBALL"
  fi

  log "installing tarball into an isolated OpenClaw npm project…"
  local install_log
  install_log="$SMOKE_DIR/install.log"
  if ! openclaw plugins install --force --accept-capabilities "npm-pack:$TARBALL" >"$install_log" 2>&1; then
    cat "$install_log" >&2
    fail "openclaw plugins install failed"
  fi
  if grep -qi "dangerous code patterns detected" "$install_log"; then
    cat "$install_log" >&2
    fail "install scanner reported dangerous code patterns"
  fi
  local manifest
  manifest="$(find "$OPENCLAW_STATE_DIR/npm/projects" -path '*/node_modules/hindsight-memory/package.json' -print -quit)"
  [[ -f "$manifest" ]] || fail "could not locate the installed plugin"
  (
    cd "$(dirname "$manifest")"
    node --input-type=module -e 'await import("@vectorize-io/hindsight-agent-sdk"); await import("@vectorize-io/hindsight-client")'
  )

  openclaw config set plugins.entries.hindsight-memory.config.hindsightApiUrl "$TEST_API_URL"
  openclaw config set plugins.entries.hindsight-memory.hooks.allowConversationAccess true
  openclaw config validate
  local doctor_out doctor_rc=0
  doctor_out="$(openclaw plugins doctor 2>&1)" || doctor_rc=$?
  assert_doctor_clean "$doctor_out" "$doctor_rc" "remote server configuration"

  log "🎉 all smoke tests passed"
}

main "$@"
