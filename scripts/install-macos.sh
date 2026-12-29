#!/usr/bin/env bash
# Build Kip.app, install it into /Applications, and sign it with the local
# codesigning identity when one is available (see github.com/abcdlsj/macos-codesign),
# so macOS TCC permissions survive rebuilds. Falls back to ad-hoc signing, so a
# fresh clone or an open-source contributor can still run it.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="Kip"
TARGET="/Applications/${APP_NAME}.app"
KEYCHAIN="${HOME}/Library/Keychains/login.keychain-db"
BUILT_APP="build/stable-macos-arm64/Kip.app"

[[ "$(uname -s)" == "Darwin" ]] || { echo "install-macos.sh only runs on macOS" >&2; exit 1; }

# Resolve a local code-signing identity without committing any identity name.
# Order: KIP_SIGN_IDENTITY -> MACOS_SIGN_IDENTITY -> APPLE_SIGNING_IDENTITY ->
# ~/.config/macos-codesign/identity (written by abcdlsj/macos-codesign install.sh)
# -> ad-hoc "-".
resolve_sign_identity() {
  local override="${1:-}" cand=""
  [[ -n "$override" ]] && cand="$override"
  [[ -z "$cand" ]] && cand="${MACOS_SIGN_IDENTITY:-}"
  [[ -z "$cand" ]] && cand="${APPLE_SIGNING_IDENTITY:-}"
  if [[ -z "$cand" && -f "${HOME}/.config/macos-codesign/identity" ]]; then
    cand="$(sed -n '1p' "${HOME}/.config/macos-codesign/identity" | sed 's/\r$//')"
  fi
  if [[ -n "$cand" ]] && security find-identity -v -p codesigning "${KEYCHAIN}" 2>/dev/null | grep -Fq "\"${cand}\""; then
    printf '%s\n' "$cand"
    return 0
  fi
  printf '%s\n' "-"
}

SIGN_ID="$(resolve_sign_identity "${KIP_SIGN_IDENTITY:-}")"

cd "$ROOT_DIR"
bun -e 'import { resolveAccountBuildConfig } from "./scripts/account-build-config"; const c = resolveAccountBuildConfig(); console.log(c.enabled ? `Account sync: enabled (${c.serverUrl} via ${c.source})` : "Account sync: disabled (open-source build)");'
bun install --frozen-lockfile
bun run build

if [[ ! -d "$BUILT_APP" ]]; then
  echo "build did not produce $BUILT_APP" >&2
  exit 1
fi

osascript -e "quit app \"${APP_NAME}\"" >/dev/null 2>&1 || true
pkill -x "$(basename "$TARGET" .app | tr '[:upper:]' '[:lower:]' | sed 's/ //g')" 2>/dev/null || true
rm -rf "$TARGET"
ditto "$BUILT_APP" "$TARGET"

if [[ "$SIGN_ID" != "-" ]]; then
  echo "Signing ${TARGET} with identity: ${SIGN_ID}"
  codesign --force --deep --keychain "$KEYCHAIN" --sign "$SIGN_ID" "$TARGET"
else
  echo "No local codesigning identity found; falling back to ad-hoc signing."
  echo "Run install.sh from abcdlsj/macos-codesign to set up a stable identity."
  codesign --force --deep --sign - "$TARGET"
fi
codesign --verify --deep --strict "$TARGET"

if [[ "${KIP_NO_LAUNCH:-0}" != "1" ]]; then
  open "$TARGET"
fi
echo "Installed ${TARGET}"
