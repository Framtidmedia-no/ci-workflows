#!/usr/bin/env bash
# Selvtest for installasjonen av Claude Code i sentry-agent.yml (FRA-2258).
#
#   bash tests/claude-code-install.test.sh           statisk sjekk (går overalt, også lokalt på Mac)
#   bash tests/claude-code-install.test.sh kjor      versjon mot actionens låste versjon, så blokken fra workflowen på Linux x64
#
# Binæren lastes ned for den låste versjonen og sjekkes mot en låst sha256 før den kjøres. Ikke `curl | bash`.
set -uo pipefail
RAD="$(cd "$(dirname "$0")/.." && pwd)"
SA="$RAD/.github/workflows/sentry-agent.yml"
MODUS="${1:-statisk}"

ok=0; feil() { echo "FEILET: $*" >&2; exit 1; }
bra() { echo "  ok: $*"; ok=$((ok+1)); }

trekk() { awk -v n="$2" '/# >>> claude-code/{i++; if(i==n){f=1;next}} /# <<< claude-code/{f=0} f' "$1" | sed 's/^          //'; }
verdi() { grep -E "^[[:space:]]+$2:" "$1" | head -1 | sed -E "s/^[[:space:]]+$2:[[:space:]]*'?([^' ]+)'?.*/\1/"; }

statisk() {
  echo "== Statisk"
  if grep -nE 'curl[^|]*\|[[:space:]]*(ba)?sh' "$SA"; then feil "sentry-agent.yml kjører fortsatt et nedlastet skript rett fra curl"; fi
  bra "ingen curl | bash"
  local a b
  a="$(trekk "$SA" 1)"; b="$(trekk "$SA" 2)"
  [ -n "$a" ] && [ -n "$b" ] || feil "sentry-agent.yml skal ha to claude-code-blokker (triage og fiks)"
  [ "$a" = "$b" ] || feil "claude-code-blokkene i sentry-agent.yml er ikke like"
  [ -z "$(trekk "$SA" 3)" ] || feil "flere enn to claude-code-blokker"
  bra "samme installasjonsblokk i triage og fiks"
  [[ "$(verdi "$SA" CLAUDE_CODE_VERSION)" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || feil "CLAUDE_CODE_VERSION er ikke en låst versjon"
  [[ "$(verdi "$SA" CLAUDE_CODE_SHA256)" =~ ^[a-f0-9]{64}$ ]] || feil "CLAUDE_CODE_SHA256 mangler eller er ikke en sha256"
  bra "versjon og sha256 er låst"

  # FRA-2181: Renovate bumpet uses: til en ny SHA, men CLAUDE_ACTION_DIR pekte fortsatt på den gamle mappen.
  # Da finner ikke installasjonssteget actionen, og hver kjøring stopper før Claude.
  local dir_sha shas
  dir_sha="$(verdi "$SA" CLAUDE_ACTION_DIR | sed -E 's#.*/##')"
  [[ "$dir_sha" =~ ^[a-f0-9]{40}$ ]] || feil "CLAUDE_ACTION_DIR slutter ikke på en full SHA"
  shas="$(grep -oE 'anthropics/claude-code-action@[a-f0-9]{40}' "$SA" | sed 's/.*@//' | sort -u)"
  [ -n "$shas" ] || feil "fant ingen uses: anthropics/claude-code-action@<sha>"
  [ "$shas" = "$dir_sha" ] || feil "CLAUDE_ACTION_DIR ($dir_sha) er ikke lik uses:-pinnen ($(echo $shas))"
  bra "CLAUDE_ACTION_DIR og uses:-pinnen er samme SHA"
  # Kommentaren over versjonen sier hvilken action-SHA versjonen er hentet fra. Den skal følge pinnen.
  grep -qE "claude-code-action@${dir_sha:0:7} " "$SA" || feil "kommentaren for CLAUDE_CODE_VERSION nevner ikke claude-code-action@${dir_sha:0:7}"
  bra "versjonskommentaren følger pinnen"
}

# Nett: versjonen skal være den samme som actionen selv låser i base-action/action.yml for pinnen.
versjon_mot_action() {
  echo "== Versjon mot actionen"
  local dir_sha laast egen
  dir_sha="$(verdi "$SA" CLAUDE_ACTION_DIR | sed -E 's#.*/##')"
  laast="$(curl -fsSL "https://raw.githubusercontent.com/anthropics/claude-code-action/$dir_sha/base-action/action.yml" \
    | grep -oE 'CLAUDE_CODE_VERSION="[0-9.]+"' | head -1 | grep -oE '[0-9.]+')" || feil "kunne ikke lese base-action/action.yml for $dir_sha"
  egen="$(verdi "$SA" CLAUDE_CODE_VERSION)"
  [ "$laast" = "$egen" ] || feil "CLAUDE_CODE_VERSION er $egen, men claude-code-action@${dir_sha:0:7} låser $laast"
  bra "CLAUDE_CODE_VERSION $egen er den actionen låser"
}

kjor() {
  echo "== Kjør blokken"
  [ "$(uname -s)-$(uname -m)" = "Linux-x86_64" ] || feil "kjor-modus krever Linux x86_64"
  local tmp; tmp="$(mktemp -d)"
  CLAUDE_CODE_VERSION="$(verdi "$SA" CLAUDE_CODE_VERSION)"; export CLAUDE_CODE_VERSION
  CLAUDE_CODE_SHA256="$(verdi "$SA" CLAUDE_CODE_SHA256)"; export CLAUDE_CODE_SHA256
  mkdir -p "$tmp/home" "$tmp/runner"
  HOME="$tmp/home" RUNNER_TEMP="$tmp/runner" bash -c "$(trekk "$SA" 1)" || feil "blokken feilet"
  [ -x "$tmp/home/.local/bin/claude" ] || feil "fant ikke kjørbar claude i \$HOME/.local/bin"
  bra "riktig binær installert og verifisert ($("$tmp/home/.local/bin/claude" --version))"

  # Feil sjekksum skal stoppe før noe installeres.
  mkdir -p "$tmp/home2" "$tmp/runner2"
  if HOME="$tmp/home2" RUNNER_TEMP="$tmp/runner2" CLAUDE_CODE_SHA256="$(printf '0%.0s' {1..64})" bash -c "$(trekk "$SA" 1)" >/dev/null 2>&1; then
    feil "feil sjekksum ble godtatt"
  fi
  [ ! -e "$tmp/home2/.local/bin/claude" ] || feil "binæren ble installert selv om sjekksummen var feil"
  bra "feil sjekksum stopper installasjonen"
  rm -rf "$tmp"
}

case "$MODUS" in
  statisk) statisk ;;
  versjon) statisk; versjon_mot_action ;;
  kjor) statisk; versjon_mot_action; kjor ;;
  *) feil "ukjent modus $MODUS" ;;
esac
echo "claude-code-install: $ok ok"
