#!/usr/bin/env bash
# miniCode installieren oder aktualisieren:
#   curl -fsSL https://raw.githubusercontent.com/stele99/miniCode/main/install.sh | bash
#
# Installiert bei Bedarf uv (https://docs.astral.sh/uv/) und damit miniCode als Befehl `minicode`
# (nach ~/.local/bin). Erneut ausführen = auf den neuesten Stand bringen.
# Andere Version: MINICODE_REF=<branch|tag|commit> vor `bash` setzen.
set -euo pipefail

REPO="https://github.com/stele99/miniCode"
REF="${MINICODE_REF:-main}"
SOURCE="${MINICODE_SOURCE:-git+${REPO}@${REF}#subdirectory=cli}"
ORIG_PATH="$PATH"   # PATH des Aufrufers, für den Hinweis am Ende

info() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m  %s\n' "$*" >&2; }
fail() { printf '\033[1;31m✗\033[0m  %s\n' "$*" >&2; exit 1; }

case "$(uname -s)" in
  Linux|Darwin) ;;
  *) fail "Nur Linux und macOS werden unterstützt." ;;
esac

command -v git >/dev/null 2>&1 || fail "git fehlt (z.B. apt install git) – uv braucht es, um miniCode von GitHub zu holen."

if ! command -v uv >/dev/null 2>&1; then
  if [ -x "$HOME/.local/bin/uv" ]; then
    export PATH="$HOME/.local/bin:$PATH"
  else
    info "Installiere uv (Python-Paketmanager von Astral)"
    command -v curl >/dev/null 2>&1 || fail "curl fehlt."
    curl -LsSf https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh
    export PATH="$HOME/.local/bin:$PATH"
  fi
fi
command -v uv >/dev/null 2>&1 || fail "uv ist nicht im PATH (erwartet in ~/.local/bin)."

info "Installiere miniCode ($REF)"
uv tool install --force --python ">=3.10" "$SOURCE"

bin_dir="$(uv tool dir --bin 2>/dev/null || echo "$HOME/.local/bin")"
case ":$ORIG_PATH:" in
  *":$bin_dir:"*) ;;
  *)
    # mit dem PATH des Aufrufers, sonst hält uv den Ordner für schon eingetragen
    PATH="$ORIG_PATH" "$(command -v uv)" tool update-shell >/dev/null 2>&1 || true
    warn "$bin_dir war noch nicht im PATH – ist eingetragen, gilt ab einem neuen Terminal."
    warn "Sofort: export PATH=\"$bin_dir:\$PATH\""
    ;;
esac

if [ "$(uname -s)" = Linux ] && ! command -v bwrap >/dev/null 2>&1; then
  warn "bubblewrap fehlt: bash-Befehle laufen dann ohne Sandbox. Nachinstallieren: sudo apt install bubblewrap"
fi

info "Fertig. Starten mit: minicode"
