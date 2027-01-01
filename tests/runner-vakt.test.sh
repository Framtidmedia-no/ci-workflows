#!/usr/bin/env bash
# Selvtest for runner-vakten (FRA-2060): fork-kode skal aldri nå de persistente runnerne, og et feilet
# runner-valg skal aldri gjøre en påkrevd sjekk til «skipped». Ingen nettverk (falsk `gh`).
set -uo pipefail
RAD="$(cd "$(dirname "$0")/.." && pwd)"
WFD="$RAD/.github/workflows"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
awk '/>>> velg/{f=1;next} /<<< velg/{f=0} f' "$WFD/velg-runner.yml" | sed 's/^          //' > "$TMP/velg.sh"
[ -s "$TMP/velg.sh" ] || { echo "FEILET: fant ikke velg-skriptet i velg-runner.yml"; exit 1; }

mkdir -p "$TMP/bin"
printf '#!/usr/bin/env bash\n[ -n "${GH_FEIL:-}" ] && exit 1\nexit 0\n' > "$TMP/bin/gh"
chmod +x "$TMP/bin/gh"

R=eier/repo
EGEN='["self-hosted","framtid-ci"]'
HOSTET='"ubuntu-latest"'
ok=0
velg() { # hendelse pr-nummer head-repo aldri-overløp [github-etiketter]
  local ut="$TMP/output"; : > "$ut"
  env PATH="$TMP/bin:$PATH" GITHUB_OUTPUT="$ut" GITHUB_STEP_SUMMARY=/dev/null GITHUB_REPOSITORY="$R" GITHUB_REPOSITORY_OWNER="${EIER-eier}" GITHUB_RUN_ID=1 \
    HENDELSE="$1" PR_NUMMER="$2" HEAD_REPO="$3" ALDRI_OVERLOP="$4" GITHUB_VALG="${5:-$HOSTET}" \
    BASE="$EGEN" TERSKEL=12 STATUS="${STATUS_T-}" TILLAT_OVERLOP="${TILLAT-}" GREN="${GREN_T-feature/x}" PR_FORFATTER_TYPE="${FORFATTER-User}" \
    SENDER_TYPE="${SENDER-User}" AKTOR="${AKTOR_T-utvikler}" UTLOSER="${UTLOSER_T-utvikler}" \
    NODOVERLOP="${NODOV-}" bash "$TMP/velg.sh" > /dev/null 2>&1
  grep '^etiketter=' "$ut" | tail -1 | cut -d= -f2-
}
forvent() { local navn="$1" onsket="$2" fikk; shift 2; fikk="$(velg "$@")"
  [ "$fikk" = "$onsket" ] || { echo "FEILET: ${navn} (fikk [${fikk}], ønsket [${onsket}])" >&2; exit 1; }
  echo "  ok: $navn"; ok=$((ok+1)); }

forvent "intern PR med aldri-overløp bruker egne runnere" "$EGEN" pull_request 7 "$R" true
forvent "intern PR uten last bruker egne runnere" "$EGEN" pull_request 7 "$R" ""
forvent "push bruker egne runnere" "$EGEN" push "" "" true
forvent "fork-PR med aldri-overløp går til GitHub" "$HOSTET" pull_request 7 annen/fork true
forvent "fork-PR uten aldri-overløp går til GitHub" "$HOSTET" pull_request 7 annen/fork ""
forvent "pull_request_target fra fork går til GitHub" "$HOSTET" pull_request_target 7 annen/fork true
forvent "slettet fork (tomt head-repo) går til GitHub" "$HOSTET" pull_request 7 "" true
forvent "PR-hendelse uten nummer og head-repo regnes som fork" "$HOSTET" pull_request "" "" true
forvent "fork kan ikke få egne runnere via github-etiketter" "$HOSTET" pull_request 7 annen/fork true "$EGEN"

# Bot-kontoer kjører tredjepartskode ved install. Ubeskyttede refs og ukjente hendelser går også til GitHub.
FORFATTER=Bot forvent "PR skrevet av bot går til GitHub" "$HOSTET" pull_request 7 "$R" true
SENDER=Bot forvent "bot som pushet til menneskes PR går til GitHub" "$HOSTET" pull_request 7 "$R" true
AKTOR_T='renovate[bot]' forvent "renovate[bot] som aktør går til GitHub" "$HOSTET" pull_request 7 "$R" true
UTLOSER_T='dependabot[bot]' forvent "bot som utløser går til GitHub" "$HOSTET" pull_request 7 "$R" true
GREN_T=renovate/next-16 forvent "renovate/-branch går til GitHub" "$HOSTET" pull_request 7 "$R" true
GREN_T=dependabot/npm/x forvent "dependabot/-branch går til GitHub" "$HOSTET" pull_request 7 "$R" true
# FRA-2460: menneskestartede push/workflow_dispatch på ubeskyttet ref går til egne runnere (kø), ikke GitHub.
forvent "workflow_dispatch på ubeskyttet ref av menneske bruker egne runnere" "$EGEN" workflow_dispatch "" "" true
forvent "ukjent beskyttelse av menneskes dispatch bruker egne runnere" "$EGEN" workflow_dispatch "" "" true
forvent "workflow_dispatch på beskyttet ref bruker egne runnere" "$EGEN" workflow_dispatch "" "" true
forvent "push til ubeskyttet ref av menneske bruker egne runnere" "$EGEN" push "" "" ""
AKTOR_T='renovate[bot]' forvent "workflow_dispatch på ubeskyttet ref av bot går til GitHub" "$HOSTET" workflow_dispatch "" "" true
UTLOSER_T='dependabot[bot]' forvent "push på ubeskyttet ref utløst av bot går til GitHub" "$HOSTET" push "" "" true
GREN_T=sentry/fix-1 forvent "workflow_dispatch på sentry/-branch går til GitHub" "$HOSTET" workflow_dispatch "" "" true
GREN_T=renovate/x forvent "workflow_dispatch på renovate/-branch går til GitHub" "$HOSTET" workflow_dispatch "" "" true
GREN_T=dependabot/npm/x forvent "workflow_dispatch på dependabot/-branch av menneske går til GitHub" "$HOSTET" workflow_dispatch "" "" true
GREN_T=renovate/x forvent "push til renovate/-branch av menneske går til GitHub" "$HOSTET" push "" "" ""
GREN_T=dependabot/npm/x forvent "push til dependabot/-branch av menneske går til GitHub" "$HOSTET" push "" "" ""
GREN_T=sentry/fix-1 forvent "PR fra sentry/-branch går til GitHub" "$HOSTET" pull_request 7 "$R" ""
GREN_T=sentry/fix-1 forvent "sentry/ kan ikke få egne runnere via github-etiketter" "$HOSTET" pull_request 7 "$R" "" "$EGEN"
GREN_T=Sentry/fix-1 forvent "Sentry/ med store bokstaver går til GitHub" "$HOSTET" pull_request 7 "$R" "" "$EGEN"
GREN_T=SENTRY/fix-1 forvent "SENTRY/ går til GitHub" "$HOSTET" workflow_dispatch "" "" ""
GREN_T=Renovate/x forvent "Renovate/ med store bokstaver går til GitHub" "$HOSTET" push "" "" ""
GREN_T=Dependabot/npm/x forvent "Dependabot/ med store bokstaver går til GitHub" "$HOSTET" pull_request 7 "$R" ""
# FRA-2460: nødventil CI_NODOVERLOP=true sender alt til GitHub (når egne runnere er nede).
NODOV=true forvent "CI_NODOVERLOP=true: PR går til GitHub" "$HOSTET" pull_request 7 "$R" ""
NODOV=true forvent "CI_NODOVERLOP=true: push går til GitHub" "$HOSTET" push "" "" true
NODOV=true forvent "CI_NODOVERLOP=true: kan ikke overstyres av github-etiketter" "$HOSTET" pull_request 7 "$R" "" "$EGEN"
NODOV=false forvent "CI_NODOVERLOP=false: egne runnere" "$EGEN" pull_request 7 "$R" ""
forvent "ukjent hendelse går til GitHub" "$HOSTET" repository_dispatch "" "" true
# FRA-2460: kø er standard. Overløp til GitHub bare med CI_TILLAT_OVERLOP=true (CI_ALDRI_OVERLOP=true overstyrer).
FULLT="14,14,$(date +%s)"
STATUS_T="$FULLT" forvent "alle opptatt uten CI_TILLAT_OVERLOP: kø på egne runnere" "$EGEN" pull_request 7 "$R" ""
STATUS_T="$FULLT" TILLAT=false forvent "alle opptatt med CI_TILLAT_OVERLOP=false: kø på egne runnere" "$EGEN" pull_request 7 "$R" ""
STATUS_T="$FULLT" TILLAT=true forvent "alle opptatt med CI_TILLAT_OVERLOP=true: GitHub" "$HOSTET" pull_request 7 "$R" ""
STATUS_T="14,14,$(( $(date +%s) - 1000 ))" TILLAT=true forvent "utløpt status med CI_TILLAT_OVERLOP=true: egne runnere" "$EGEN" pull_request 7 "$R" ""
STATUS_T="2,14,$(date +%s)" TILLAT=true forvent "ledig kapasitet med CI_TILLAT_OVERLOP=true: egne runnere" "$EGEN" pull_request 7 "$R" ""
STATUS_T="$FULLT" TILLAT=true forvent "CI_ALDRI_OVERLOP=true overstyrer CI_TILLAT_OVERLOP=true" "$EGEN" pull_request 7 "$R" true
GH_FEIL=1 forvent "oppslag som feiler gir egne runnere uten opt-in" "$EGEN" pull_request 7 "$R" ""
GH_FEIL=1 TILLAT=true forvent "oppslag som feiler gir egne runnere også med opt-in" "$EGEN" pull_request 7 "$R" ""
STATUS_T="$FULLT" TILLAT=true forvent "fullt med opt-in: fork går fortsatt til GitHub" "$HOSTET" pull_request 7 annen/fork ""
FORFATTER=Bot forvent "bot kan ikke få egne runnere via github-etiketter" "$HOSTET" pull_request 7 "$R" true "$EGEN"

# FRA-3259: egne runnere i Framtidmedia-no er engangs-VM-er (én per jobb), så bot-, avhengighets- og sentry-kjøringer går
# dit. Bare den eieren: andres egne runnere kan være persistente. Fork og ukjente hendelser står fortsatt på GitHub.
FM=Framtidmedia-no
EIER=$FM FORFATTER=Bot forvent "FM: PR skrevet av bot bruker egne runnere" "$EGEN" pull_request 7 "$R" ""
EIER=$FM AKTOR_T='renovate[bot]' forvent "FM: renovate[bot] som aktør bruker egne runnere" "$EGEN" pull_request 7 "$R" ""
EIER=$FM GREN_T=renovate/x forvent "FM: renovate/-branch bruker egne runnere" "$EGEN" pull_request 7 "$R" ""
EIER=$FM GREN_T=dependabot/npm/x forvent "FM: dependabot/-branch bruker egne runnere" "$EGEN" push "" "" ""
EIER=$FM GREN_T=sentry/fix-1 forvent "FM: sentry/-branch bruker egne runnere" "$EGEN" pull_request 7 "$R" ""
EIER=$FM forvent "FM: fork går fortsatt til GitHub" "$HOSTET" pull_request 7 annen/fork ""
EIER=$FM FORFATTER=Bot forvent "FM: bot fra fork går til GitHub" "$HOSTET" pull_request 7 annen/fork "" "$EGEN"
EIER=$FM forvent "FM: ukjent hendelse går til GitHub" "$HOSTET" repository_dispatch "" "" ""
EIER=$FM NODOV=true GREN_T=renovate/x forvent "FM: nødventilen gjelder også renovate" "$HOSTET" pull_request 7 "$R" ""
EIER=annen-org GREN_T=renovate/x forvent "annen eier: renovate går fortsatt til GitHub" "$HOSTET" pull_request 7 "$R" ""
# FRA-3355: Gange-Rolv-AS har de samme engangs-VM-ene som Framtidmedia-no, så bot-brancher går dit. Fork gjør aldri det.
EIER=Gange-Rolv-AS GREN_T=renovate/x forvent "Gange-Rolv: renovate-branch bruker egne runnere" "$EGEN" pull_request 7 "$R" ""
EIER=gange-rolv-as FORFATTER=Bot SENDER=Bot AKTOR_T='renovate[bot]' forvent "Gange-Rolv: bot-konto bruker egne runnere" "$EGEN" pull_request 7 "$R" ""
EIER=Gange-Rolv-AS forvent "Gange-Rolv: fork går til GitHub" "$HOSTET" pull_request 7 annen/fork ""
EIER=Gange-Rolv-AS forvent "Gange-Rolv: ukjent hendelse går til GitHub" "$HOSTET" issue_comment "" "" ""
# FRA-3357: Framtid-Tech-Helge og Framtid-Tech-Frank ligger i samme enterprise og bruker de samme engangs-VM-ene.
for org in Framtid-Tech-Helge Framtid-Tech-Frank; do
  EIER=$org GREN_T=renovate/x forvent "$org: renovate-branch bruker egne runnere" "$EGEN" pull_request 7 "$R" ""
  EIER=$org GREN_T=sentry/fix-1 forvent "$org: sentry-branch bruker egne runnere" "$EGEN" pull_request 7 "$R" ""
  EIER=$org FORFATTER=Bot SENDER=Bot AKTOR_T='renovate[bot]' forvent "$org: bot-konto bruker egne runnere" "$EGEN" pull_request 7 "$R" ""
  EIER=$org FORFATTER=Bot forvent "$org: bot fra fork går til GitHub" "$HOSTET" pull_request 7 annen/fork ""
  EIER=$org forvent "$org: ukjent hendelse går til GitHub" "$HOSTET" issue_comment "" "" ""
  EIER=$org NODOV=true GREN_T=renovate/x forvent "$org: nødventilen gjelder" "$HOSTET" pull_request 7 "$R" ""
done

# Selve valg-jobben skal ikke starte på egen runner for disse, og et krasjet valg skal aldri gi egen runner.
linje="$(grep -E '^    runs-on:' "$WFD/velg-runner.yml")"
for krav in "github.event.pull_request.user.type == 'Bot'" "github.event.sender.type == 'Bot'" "endsWith(github.actor, '[bot]')" \
  "endsWith(github.triggering_actor, '[bot]')" "startsWith(github.head_ref || github.ref_name, 'renovate/')" "startsWith(github.head_ref || github.ref_name, 'dependabot/')" \
  "contains(vars.CI_RUNS_ON, 'self-hosted')" "vars.CI_TILLAT_OVERLOP" "vars.CI_NODOVERLOP == 'true'"; do
  case "$linje" in *"$krav"*) ok=$((ok+1)) ;; *) echo "FEILET: runs-on i velg-runner mangler: $krav" >&2; exit 1 ;; esac
done
# FRA-2460: valg-jobben skal selv kjøre på egne runnere, så ingen regel om ubeskyttet ref lenger.
case "$linje" in *ref_protected*) echo "FEILET: runs-on i velg-runner sender fortsatt ubeskyttet ref til GitHub" >&2; exit 1 ;; esac
grep -Fq "contains(inputs.github-etiketter, 'self-hosted') && '\"ubuntu-latest\"'" "$WFD/velg-runner.yml" \
  || { echo "FEILET: fallback i velg-runner kan gi egen runner" >&2; exit 1; }
grep -E '^    runs-on:' "$WFD/tree-gronn.yml" | grep -Fq 'inputs.sparing' \
  || { echo "FEILET: avgjørelsen i tree-gronn må kjøre hostet med sparing" >&2; exit 1; }
echo "  ok: valg-jobben og tree-gronn holder seg på GitHub"

# Hver runs-on som kan gi en egen runner må ha fork-vakten i selve uttrykket.
VAKT="github.event.pull_request.number && github.event.pull_request.head.repo.full_name != github.repository"
for f in "$WFD"/*.yml; do
  while IFS= read -r linje; do
    case "$linje" in
      *"$VAKT"*) ok=$((ok+1)) ;;
      *) echo "FEILET: runs-on uten fork-vakt i $(basename "$f"): $linje" >&2; exit 1 ;;
    esac
  done < <(grep -E '^[[:space:]]+runs-on:.*fromJSON' "$f")
done
echo "  ok: alle runs-on med fromJSON har fork-vakt"
for f in "$WFD"/*.yml; do
  case "$(basename "$f")" in selvtest-ci-sparing.yml) continue ;; esac
  if grep -E '^[[:space:]]+runs-on:' "$f" | grep -q 'ref_protected'; then echo "FEILET: $(basename "$f") sender ubeskyttet ref til GitHub (FRA-2460)" >&2; exit 1; fi
done
echo "  ok: ingen runs-on sender ubeskyttet ref til GitHub"; ok=$((ok+1))

# Lint-porten: feilet runner-valg skal gi en kjøring på GitHub, ikke en hoppet sjekk.
blokk="$(awk '/^  lint-port:/{f=1} f&&/^    steps:/{exit} f' "$WFD/lint-gate.yml")"
grep -Fq 'if: ${{ !cancelled() && !inputs.hopp-over }}' <<< "$blokk" \
  || { echo "FEILET: lint-port mangler !cancelled() && !inputs.hopp-over" >&2; exit 1; }
echo "  ok: lint-port kjører selv om runner-valget feilet"; ok=$((ok+1))
grep -Fq "needs.runner.outputs.etiketter || '\"ubuntu-latest\"'" <<< "$blokk" \
  || { echo "FEILET: lint-port mangler fallback til ubuntu-latest" >&2; exit 1; }
echo "  ok: lint-port faller tilbake til ubuntu-latest"; ok=$((ok+1))

# Ett runner-valg per kjøring: kalleren kan sende sitt valg inn, og da startes ikke lint-gate sin egen (hostede) runner-jobb.
blokk="$(awk '/^  runner:/{f=1;next} f&&/^  [a-z-]+:$/{exit} f' "$WFD/lint-gate.yml")"
grep -Fq "if: \${{ !inputs.hopp-over && inputs.runs-on == '' }}" <<< "$blokk" \
  || { echo "FEILET: lint-gate sin runner-jobb hoppes ikke over når kalleren sender runs-on" >&2; exit 1; }
echo "  ok: lint-gate starter ikke eget runner-valg når kalleren har valgt"; ok=$((ok+1))
grep -E '^    runs-on:' "$WFD/lint-gate.yml" | grep -Fq "fromJSON(inputs.runs-on || needs.runner.outputs.etiketter || '\"ubuntu-latest\"')" \
  || { echo "FEILET: lint-port bruker ikke kallerens runs-on med fallback til eget valg og ubuntu-latest" >&2; exit 1; }
echo "  ok: lint-port bruker kallerens valg, ellers eget, ellers ubuntu-latest"; ok=$((ok+1))

# Små jobber i felles PR-workflows skal ikke være låst til hostet runner (hver koster et fakturert minutt), og hver
# runs-on som kan gi egen runner skal ha hele FRA-2060-vakten, ikke bare fork/sentry: kallerens input er ikke nok vern.
for f in sikkerhet.yml supabase-test.yml lint-gate.yml; do
  if grep -En '^    runs-on: ubuntu-latest' "$WFD/$f" >&2; then
    echo "FEILET: $f har jobb låst til ubuntu-latest" >&2; exit 1
  fi
  while IFS= read -r linje; do
    for krav in "github.event.pull_request.user.type == 'Bot'" "github.event.sender.type == 'Bot'" "endsWith(github.actor, '[bot]')" \
      "endsWith(github.triggering_actor, '[bot]')" "startsWith(github.head_ref || github.ref_name, 'renovate/')" "startsWith(github.head_ref || github.ref_name, 'dependabot/')" \
      "startsWith(github.head_ref || github.ref_name, 'sentry/')" "vars.CI_NODOVERLOP == 'true'"; do
      case "$linje" in *"$krav"*) ;; *) echo "FEILET: runs-on i $f mangler: $krav" >&2; exit 1 ;; esac
    done
    case "$linje" in *ref_protected*) echo "FEILET: runs-on i $f sender fortsatt ubeskyttet ref til GitHub" >&2; exit 1 ;; esac
    ok=$((ok+1))
  done < <(grep -E '^    runs-on:.*fromJSON' "$WFD/$f")
done
echo "  ok: sikkerhet, supabase-test og lint-gate følger runner-valget bak hele vakten"
# Tom runs-on-input skal aldri krasje fromJSON i sikkerhet.yml (kallerens valg kan være tomt hvis runner-jobben feilet).
[ "$(grep -cF "fromJSON(inputs.runs-on || vars.CI_RUNS_ON || '\"ubuntu-latest\"')" "$WFD/sikkerhet.yml")" = 3 ] \
  || { echo "FEILET: sikkerhet.yml mangler fallback for tom runs-on i alle tre jobbene" >&2; exit 1; }
echo "  ok: sikkerhet.yml tåler tom runs-on"; ok=$((ok+1))

# FRA-2460: lint-gate må kalle en velg-runner som ikke sender overløp/flere hendelser til GitHub (gammel pin gjorde det).
pin="$(grep -E '^[[:space:]]+uses: Framtidmedia-no/ci-workflows/\.github/workflows/velg-runner\.yml@' "$WFD/lint-gate.yml")"
case "$pin" in *9744cd6997c4ca73464aa3cc5bd27a730d212540*) echo "FEILET: lint-gate peker fortsatt på gammel velg-runner (9744cd6)" >&2; exit 1 ;; esac
grep -Eq '@[0-9a-f]{40} # main 2027-01-01 \(FRA-3355\)$' <<< "$pin" \
  || { echo "FEILET: lint-gate sin velg-runner-pin er ikke en full SHA med kommentaren «# main 2027-01-01 (FRA-3355)»" >&2; exit 1; }
echo "  ok: lint-gate bruker oppdatert velg-runner"; ok=$((ok+1))

# FRA-2460: alle jobber i gjenbrukbare workflows går bak vaktgruppen og vars.CI_RUNS_ON, unntatt sikkerhetsporter og
# tester av GitHub-oppførsel. Disse står på GitHub og må ha en kommentar som sier hvorfor.
CANON="(vars.CI_NODOVERLOP == 'true' || (github.event.pull_request.number && github.event.pull_request.head.repo.full_name != github.repository) || !contains(fromJSON('[\"pull_request\",\"push\",\"workflow_dispatch\",\"schedule\",\"merge_group\"]'), github.event_name) || (github.repository_owner != 'Framtidmedia-no' && github.repository_owner != 'Gange-Rolv-AS' && github.repository_owner != 'Framtid-Tech-Helge' && github.repository_owner != 'Framtid-Tech-Frank' && (startsWith(github.head_ref || github.ref_name, 'sentry/') || github.event.pull_request.user.type == 'Bot' || github.event.sender.type == 'Bot' || endsWith(github.actor, '[bot]') || endsWith(github.triggering_actor, '[bot]') || startsWith(github.head_ref || github.ref_name, 'renovate/') || startsWith(github.head_ref || github.ref_name, 'dependabot/')))) && 'ubuntu-latest' ||"
CANON="${CANON//\\\"/\"}"
FRITT="fromJSON(vars.CI_RUNS_ON || '\"ubuntu-latest\"')"
# Antall jobber som bevisst blir på GitHub, per fil. Filer som ikke står her skal ha 0.
blir_antall() { # fil -> antall (bash 3.2 på macOS har ikke assosiative arrayer)
  case "$1" in
    codex-review.yml|doppler-synk.yml|runner-status.yml|branch-sweep.yml|selvtest-ci-sparing.yml|selvtest-supabase.yml) echo 1 ;;
    selvtest.yml|sentry-agent.yml) echo 2 ;;
    *) echo 0 ;;
  esac
}
for f in "$WFD"/*.yml; do
  n="$(basename "$f")"; fast=0
  while IFS= read -r rad; do
    nr="${rad%%:*}"; linje="${rad#*:}"
    case "$linje" in
      *"fromJSON"*)
        case "$linje" in *"$CANON"*) ;; *) continue ;; esac ;;  # egne uttrykk dekkes av sjekkene over
      *"runs-on: ubuntu-"*)
        fast=$((fast+1))
        sed -n "$((nr>8?nr-8:1)),$((nr-1))p" "$f" | grep -Eq '# (Sikkerhetsport|Må på GitHub|hostet):' \
          || { echo "FEILET: $n:$nr ligger fast på GitHub uten kommentar «# hostet:», «# Sikkerhetsport:» eller «# Må på GitHub:»" >&2; exit 1; } ;;
    esac
  done < <(grep -nE '^[[:space:]]+runs-on:' "$f")
  [ "$fast" = "$(blir_antall "$n")" ] \
    || { echo "FEILET: $n har $fast jobber låst til GitHub, forventet $(blir_antall "$n")" >&2; exit 1; }
  ok=$((ok+1))
done
echo "  ok: faste GitHub-jobber er kommentert og telt, resten følger vaktgruppen"
hemmelig() { # $1 = hendelsesliste
  printf '%s' "runs-on: \${{ (vars.CI_NODOVERLOP == 'true' || (github.repository_owner != 'Framtidmedia-no' && github.repository_owner != 'Framtid-Tech-Helge' && github.repository_owner != 'Framtid-Tech-Frank') || (github.event.pull_request.number && github.event.pull_request.head.repo.full_name != github.repository) || !contains(fromJSON('$1'), github.event_name)) && 'ubuntu-latest' || $FRITT }}"
}
VANLIGE='["pull_request","push","workflow_dispatch","schedule","merge_group"]'
# sentry-agent startes av repository_dispatch (krever skrivetilgang til repoet).
AGENT='["pull_request","push","workflow_dispatch","schedule","merge_group","repository_dispatch"]'
for par in "claude-review.yml:1:$VANLIGE" "dependency-sak.yml:1:$VANLIGE" "sentry-lukk.yml:1:$VANLIGE" "sentry-agent.yml:4:$AGENT"; do
  IFS=: read -r fil antall liste <<< "$par"
  [ "$(grep -cF "$(hemmelig "$liste")" "$WFD/$fil")" = "$antall" ] \
    || { echo "FEILET: $fil skal ha $antall hemmelighetsjobber på egne VM-er med fork-, eier- og hendelsesvakt" >&2; exit 1; }
  ok=$((ok+1))
done
# Gange-Rolv-kode skal aldri sendes til Anthropic-API-et.
grep -Fq "github.repository_owner != 'Gange-Rolv-AS' &&" "$WFD/claude-review.yml" \
  || { echo "FEILET: claude-review.yml må hoppe over Gange-Rolv-AS" >&2; exit 1; }
ok=$((ok+1))
# harden-runner gjør ingenting på egne runnere (gratisversjonen), så en jobb som bruker den må være hostet.
for f in "$WFD"/*.yml; do
  uten=$(awk '/^  [A-Za-z0-9_-]+:[[:space:]]*$/{ if (h && !u) n++; h=0; u=0 }
    /^    runs-on: ubuntu-latest[[:space:]]*$/{u=1} /uses:[[:space:]]*step-security\/harden-runner@/{h=1}
    END{ if (h && !u) n++; print n+0 }' "$f")
  [ "$uten" = "0" ] || { echo "FEILET: $(basename "$f") har $uten jobb(er) med harden-runner som ikke er fast hostet" >&2; exit 1; }
done
ok=$((ok+1))
echo "  ok: hemmelighetsjobbene går til egne engangs-VM-er, fork og andre eiere til GitHub"
for n in actionlint.yml selvtest-live-drift.yml selvtest-sikkerhet.yml; do
  grep -E '^[[:space:]]+runs-on:' "$WFD/$n" | grep -Fq "$CANON $FRITT" \
    || { echo "FEILET: $n mangler vaktgruppen + vars.CI_RUNS_ON" >&2; exit 1; }
  ok=$((ok+1))
done
[ "$(grep -cF "$CANON $FRITT" "$WFD/selvtest.yml")" = 10 ] || { echo "FEILET: selvtest.yml skal ha 10 jobber bak vaktgruppen" >&2; exit 1; }
[ "$(grep -cF "$CANON $FRITT" "$WFD/selvtest-supabase.yml")" = 1 ] || { echo "FEILET: selvtest-supabase.yml skal ha 1 jobb bak vaktgruppen" >&2; exit 1; }
echo "  ok: actionlint og selvtester følger vaktgruppen"; ok=$((ok+1))

# FRA-2460: en jobb som venter på velg-runner må ha !cancelled() i if, ellers blir den «skipped» (grønn) når valget feiler.
for f in "$WFD"/*.yml; do
  awk -v F="$(basename "$f")" '
    /^  [a-zA-Z0-9_-]+:[[:space:]]*$/ { if (jobb != "" && bruker && !har) { print "FEILET: " F " jobb " jobb " har needs: runner uten !cancelled()" > "/dev/stderr"; feil=1 }
                                        jobb=$1; bruker=0; har=0 }
    /^    needs:.*(runner|velg)/ { bruker=1 }
    /^    if:.*!cancelled\(\)/ { har=1 }
    END { if (jobb != "" && bruker && !har) { print "FEILET: " F " jobb " jobb " har needs: runner uten !cancelled()" > "/dev/stderr"; feil=1 } exit feil }
  ' "$f" || exit 1
done
echo "  ok: alle jobber med needs på runner-valg har !cancelled()"; ok=$((ok+1))

echo "runner-vakt: $ok kontroller ok"
