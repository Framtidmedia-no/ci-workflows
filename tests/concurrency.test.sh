#!/usr/bin/env bash
# Selvtest for sentral concurrency (FRA-947): hver gjenbrukbare PR-workflow har eget gruppeprefiks `cw-<fil>-`
# (kolliderer aldri med kallerens gruppe) og avbryter bare på pull_request. Ingen concurrency på workflows som
# deployer, migrerer, kjører på timeplan eller velger runner.
set -uo pipefail
RAD="$(cd "$(dirname "$0")/.." && pwd)"
WFD="$RAD/.github/workflows"
MED="claude-review codex-review csp-sjekk lint-gate runner-vakt sikkerhet ssrf-drift supabase-test tree-gronn"
# dependency-sak: kjører på timeplan; køen står på jobben (cw-dependency-sak-…) og avbryter aldri (FRA-2767).
UTEN="velg-runner doppler-synk supabase-live-drift sentry-agent sentry-lukk dependency-sak"
feil=0
for n in $MED; do
  f="$WFD/$n.yml"
  grep -q '^  workflow_call:' "$f" || { echo "FEILET: $n er ikke workflow_call"; feil=1; continue; }
  grep -q "^  group: cw-$n-\${{ github.repository }}-\${{ github.workflow }}-\${{ github.event.pull_request.number || github.ref }}" "$f" \
    || { echo "FEILET: $n mangler gruppen cw-$n-…"; feil=1; continue; }
  grep -q "^  cancel-in-progress: \${{ github.event_name == 'pull_request' }}\$" "$f" \
    || { echo "FEILET: $n avbryter ikke bare på pull_request"; feil=1; continue; }
  echo "  ok: $n"
done
for n in $UTEN; do
  if grep -q '^concurrency:' "$WFD/$n.yml"; then echo "FEILET: $n skal ikke ha concurrency"; feil=1; else echo "  ok: $n uten concurrency"; fi
done
# Alle andre workflow_call-workflows må være vurdert (i MED eller UTEN), så nye ikke glemmes.
for f in "$WFD"/*.yml; do
  n="$(basename "$f" .yml)"
  grep -q '^  workflow_call:' "$f" || continue
  case " $MED $UTEN " in *" $n "*) ;; *) echo "FEILET: $n er workflow_call, men ikke vurdert for concurrency (legg i MED eller UTEN)"; feil=1;; esac
done
[ "$feil" = 0 ] && echo "concurrency: alt ok" || exit 1
