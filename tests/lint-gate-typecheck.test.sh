#!/usr/bin/env bash
# Selvtest for Typecheck-steget i lint-gate.yml (FRA-2258).
#
# typecheck-command skal oppføre seg som en shell-kommando, slik den gjorde da den sto som
# ${{ inputs.typecheck-command }} rett i run:. Mobile-Drift bruker
# `NODE_OPTIONS=--max-old-space-size=4096 pnpm exec tsc --noEmit`, og et ordsplittet
# $INPUT_TYPECHECK_COMMAND tolker NODE_OPTIONS=... som et kommandonavn og feiler.
#
# I tillegg: ingen ${{ inputs.* }}, ${{ github.event.* }} eller ${{ github.head_ref }} i run:-blokker
# i noen workflow (template injection).
set -uo pipefail
RAD="$(cd "$(dirname "$0")/.." && pwd)"
LG="$RAD/.github/workflows/lint-gate.yml"

ok=0; feil() { echo "FEILET: $*" >&2; exit 1; }
bra() { echo "  ok: $*"; ok=$((ok+1)); }

# run:-blokken til steget med gitt navn, uten innrykk.
run_blokk() {
  awk -v navn="$2" '
    $0 ~ "- name: " navn "$" { steg=1; next }
    steg && /^      - / { exit }
    steg && /^        run: \|/ { f=1; next }
    f { sub(/^          /, ""); print }
  ' "$1"
}

echo "== Typecheck-steget"
BLOKK="$(run_blokk "$LG" "Typecheck")"
[ -n "$BLOKK" ] || feil "fant ikke run:-blokken til Typecheck i lint-gate.yml"
case "$BLOKK" in *'${{'*) feil "Typecheck har fortsatt \${{ }} i run:";; esac
bra "ingen \${{ }} i Typecheck-steget"

kjor() { (cd "$TMP" && bash --noprofile --norc -eo pipefail -c "$BLOKK"); }
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

# 1. Miljøvariabel-prefiks som i Mobile-Drift.
UT="$(INPUT_TYPECHECK_COMMAND='NODE_OPTIONS=--max-old-space-size=4096 sh -c '"'"'echo "nodeopt=$NODE_OPTIONS"'"'" RUN=false kjor 2>&1)" \
  || feil "env-prefiks i typecheck-command feilet: $UT"
[ "$UT" = "nodeopt=--max-old-space-size=4096" ] || feil "env-prefiks ga '$UT'"
bra "env-prefiks (NODE_OPTIONS=... kommando) virker"

# 2. Vanlig kommando som i framtidtech-innhold (pnpm run typecheck).
UT="$(INPUT_TYPECHECK_COMMAND='echo run typecheck' RUN=false kjor 2>&1)" || feil "vanlig kommando feilet: $UT"
[ "$UT" = "run typecheck" ] || feil "vanlig kommando ga '$UT'"
bra "vanlig kommando virker"

# 3. Feilende kommando gir rødt steg.
if INPUT_TYPECHECK_COMMAND='false' RUN=false kjor >/dev/null 2>&1; then feil "feilende typecheck ga grønt"; fi
bra "feilende typecheck gir rødt"

# 4. Uten typecheck-command: <pm> tsc --noEmit.
UT="$(INPUT_TYPECHECK_COMMAND='' RUN='echo pnpm exec' kjor 2>&1)" || feil "default feilet: $UT"
[ "$UT" = "pnpm exec tsc --noEmit" ] || feil "default ga '$UT'"
bra "default kjører <pm> tsc --noEmit"

echo "== Template injection i run:-blokker (alle workflows)"
TREFF="$(for f in "$RAD"/.github/workflows/*.yml; do
  awk -v fil="$(basename "$f")" '
    function innrykk(s) { match(s, /^ */); return RLENGTH }
    /^ *(- +)?run: *[|>]/ { i=innrykk($0); if ($0 ~ /- +run:/) { match($0, /- +/); i+=RLENGTH }; f=1; next }
    /^ *(- +)?run: / { if ($0 ~ /\$\{\{ *(inputs\.|github\.event\.|github\.head_ref)/) print fil ":" NR ": " $0; next }
    f && NF && innrykk($0) <= i { f=0 }
    f && /\$\{\{ *(inputs\.|github\.event\.|github\.head_ref)/ { print fil ":" NR ": " $0 }
  ' "$f"
done)"
[ -z "$TREFF" ] || feil "uttrykk fra inputs/github.event/head_ref inne i run: (flytt til env:):
$TREFF"
bra "ingen inputs/github.event/head_ref-uttrykk i run:-blokker"

echo "lint-gate-typecheck: $ok ok"
