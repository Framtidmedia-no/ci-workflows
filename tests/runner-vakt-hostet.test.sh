#!/usr/bin/env bash
# Selvtest for runner-vakt.yml (FRA-2580): endrede workflow-filer med bar hostet `runs-on` feiler, velg-runner-mønsteret
# og `# hostet: <grunn>` passerer, og filer som PR-en ikke rører sjekkes aldri. Ingen nettverk (falsk `gh`).
set -uo pipefail
RAD="$(cd "$(dirname "$0")/.." && pwd)"
SJEKK="$RAD/scripts/runner-vakt/hostet.mjs"
HENT="$RAD/scripts/runner-vakt/hent-endrede.sh"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
ok=0
mkdir -p "$TMP/rot/.github/workflows"
fil() { printf '%s\n' "$2" > "$TMP/rot/.github/workflows/$1.yml"; }
# kjor <navn> <forventet-exit> <forventet-tekst-eller-"-"> <filer...>
kjor() {
  local navn="$1" exit_ons="$2" tekst="$3"; shift 3
  local ut code
  ut="$(cd "$TMP/rot" && node "$SJEKK" "$@" 2>&1)"; code=$?
  [ "$code" = "$exit_ons" ] || { echo "FEILET: $navn (exit $code, ønsket $exit_ons)"; echo "$ut"; exit 1; }
  if [ "$tekst" != "-" ]; then
    printf '%s' "$ut" | grep -qF -- "$tekst" || { echo "FEILET: $navn (mangler [$tekst])"; echo "$ut"; exit 1; }
  fi
  echo "  ok: $navn"; ok=$((ok+1))
}
W=.github/workflows

fil bar 'name: Bar
on: pull_request
jobs:
  bygg:
    runs-on: ubuntu-latest
    steps:
      - run: echo hei'
kjor "bar ubuntu-latest feiler med fil og linje" 1 "::error file=$W/bar.yml,line=5" "$W/bar.yml"

fil liste 'jobs:
  a:
    runs-on: [ubuntu-24.04]
  b:
    runs-on: ["windows-2022", x64]
  c:
    runs-on: macos-14
  d:
    runs-on:
      - ubuntu-latest
  e:
    runs-on: '"'"'ubuntu-22.04'"'"''
kjor "liste, vindu, mac, blokkliste og sitert feiler (5 feil)" 1 "5 feil" "$W/liste.yml"
kjor "linje 9 og 12 rapporteres" 1 "line=12" "$W/liste.yml"

fil moenster 'jobs:
  runner:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/velg-runner.yml@abc
  bygg:
    needs: runner
    if: ${{ !cancelled() }}
    runs-on: ${{ (github.event.pull_request.number && github.event.pull_request.head.repo.full_name != github.repository) && '"'"'ubuntu-latest'"'"' || fromJSON(needs.runner.outputs.etiketter || '"'"'"ubuntu-latest"'"'"') }}
  c:
    runs-on: ${{ fromJSON(vars.CI_RUNS_ON || '"'"'"ubuntu-latest"'"'"') }}
  d:
    runs-on: ${{ fromJSON(inputs.runs-on || '"'"'"ubuntu-latest"'"'"') }}'
kjor "velg-runner-mønster, vars.CI_RUNS_ON og inputs.runs-on passerer" 0 "ingen" "$W/moenster.yml"

fil hostetmerk 'jobs:
  a:
    runs-on: ubuntu-latest # hostet: overvåker egne runnere
  b:
    # hostet: offentlig repo, gratis minutter
    runs-on: ubuntu-latest'
kjor "# hostet: på samme linje og linja over passerer" 0 - "$W/hostetmerk.yml"

fil tomgrunn 'jobs:
  a:
    runs-on: ubuntu-latest # hostet:
  b:
    runs-on: ubuntu-latest # hostet
  c:
    # hostet: grunn to linjer opp

    runs-on: ubuntu-latest'
kjor "tom grunn, manglende kolon og kommentar to linjer opp teller ikke (3 feil)" 1 "3 feil" "$W/tomgrunn.yml"

fil egne 'jobs:
  a:
    runs-on: [self-hosted, framtid-ci]
  b:
    runs-on: self-hosted
  c:
    uses: org/repo/.github/workflows/x.yml@abc'
kjor "self-hosted og uses-jobber passerer" 0 - "$W/egne.yml"

fil inputs 'on:
  workflow_call:
    inputs:
      runs-on:
        description: JSON for runs-on, f.eks. "ubuntu-latest"
        type: string
jobs:
  a:
    runs-on: ${{ fromJSON(inputs.runs-on || '"'"'"x"'"'"') }}
    steps:
      - uses: org/action@abc
        with:
          runs-on: ubuntu-latest'
kjor "runs-on i inputs og steg-with er ikke jobb-runs-on" 0 - "$W/inputs.yml"

fil uttrykk 'jobs:
  a:
    runs-on: ${{ matrix.os }}
  b:
    runs-on: ${{ github.event_name == '"'"'push'"'"' && '"'"'ubuntu-latest'"'"' || '"'"'macos-14'"'"' }}'
kjor "uttrykk med hostet etikett uten velg-runner feiler, matrix.os gjør ikke (1 feil)" 1 "1 feil" "$W/uttrykk.yml"

# Uendret fil med brudd sjekkes ikke når den ikke er blant de endrede.
kjor "fil som ikke er endret sjekkes aldri" 0 - "$W/moenster.yml"
kjor "ingen endrede filer er grønt" 0 "ingen"

# Feilmeldingen forteller hvordan det gjøres riktig.
kjor "feilmelding viser mønsteret og README-lenken" 1 "velg-runner.yml" "$W/bar.yml"
kjor "feilmelding nevner # hostet:" 1 "# hostet: <grunn>" "$W/bar.yml"

# --- hent-endrede.sh med falsk gh ---
mkdir -p "$TMP/bin" "$TMP/fx/contents/.github/workflows"
cat > "$TMP/bin/gh" <<'GH'
#!/usr/bin/env bash
[ "$1" = api ] || exit 9
shift; sti=""; uttrykk=""
while [ $# -gt 0 ]; do
  case "$1" in
    --jq) uttrykk="$2"; shift 2 ;;
    -H) shift 2 ;;
    --paginate) shift ;;
    *) sti="$1"; shift ;;
  esac
done
case "$sti" in
  repos/eier/repo/pulls/*/files*) n="${sti#repos/eier/repo/pulls/}"; n="${n%%/*}"; jq -r "$uttrykk" "$FX/files-$n.json" ;;
  repos/fork/repo/contents/*) f="${sti#repos/fork/repo/contents/}"; f="${f%%\?ref=*}"; cat "$FX/contents/$f" ;;
  *) echo "HTTP 404: $sti" >&2; exit 1 ;;
esac
GH
chmod +x "$TMP/bin/gh"
cat > "$TMP/fx/files-7.json" <<'J'
[{"filename":"README.md","status":"modified"},
 {"filename":".github/workflows/ny.yml","status":"added"},
 {"filename":".github/workflows/endret.yaml","status":"modified"},
 {"filename":".github/workflows/borte.yml","status":"removed"},
 {"filename":".github/workflows/under/dyp.yml","status":"added"},
 {"filename":".github/workflows/../../etc.yml","status":"added"},
 {"filename":".github/actions/x/action.yml","status":"added"}]
J
printf 'jobs:\n  a:\n    runs-on: ubuntu-latest\n' > "$TMP/fx/contents/.github/workflows/ny.yml"
printf 'jobs:\n  a:\n    runs-on: self-hosted\n' > "$TMP/fx/contents/.github/workflows/endret.yaml"
mkdir -p "$TMP/ut"
export FX="$TMP/fx" GH_TOKEN=x REPO=eier/repo PR_NUMMER=7 HEAD_REPO=fork/repo HEAD_SHA=abc123 UT="$TMP/ut"
liste="$(PATH="$TMP/bin:$PATH" bash "$HENT" 2>&1)"; code=$?
[ "$code" = 0 ] || { echo "FEILET: hent-endrede exit $code"; echo "$liste"; exit 1; }
forventet=$'.github/workflows/endret.yaml\n.github/workflows/ny.yml'
[ "$(sort "$TMP/ut/.liste")" = "$forventet" ] || { echo "FEILET: hent-endrede ga feil liste:"; cat "$TMP/ut/.liste"; exit 1; }
[ -f "$TMP/ut/.github/workflows/ny.yml" ] || { echo "FEILET: hent-endrede hentet ikke innholdet"; exit 1; }
echo "  ok: hent-endrede tar bare lagt til/endret .github/workflows/*.yml|yaml på øverste nivå, hentet fra head-repoet"; ok=$((ok+1))
liste_filer=()
while IFS= read -r l; do liste_filer+=("$l"); done < "$TMP/ut/.liste"
ut="$(cd "$TMP/ut" && node "$SJEKK" "${liste_filer[@]}" 2>&1)"; code=$?
if [ "$code" != 1 ] || ! printf '%s' "$ut" | grep -qF 'file=.github/workflows/ny.yml,line=3'; then
  echo "FEILET: ende-til-ende mot hentede filer (exit $code)"; echo "$ut"; exit 1
fi
echo "  ok: hentede filer sjekkes ende-til-ende"; ok=$((ok+1))


# --- bare linjer PR-en har lagt til eller endret (FRA-2580, Renovate-pinner) ---
HDR=.github/workflows
SIK=$'jobs:\n  runner:\n    uses: org/ci/.github/workflows/velg-runner.yml@NY\n  bygg:\n    runs-on: ubuntu-latest\n    steps:\n      - run: x'
BLOKK=$'jobs:\n  a:\n    runs-on:\n      - ubuntu-latest\n    steps: []'
printf '%s\n' "$SIK" > "$TMP/fx/contents/$HDR/sik.yml"
printf '%s\n' "$BLOKK" > "$TMP/fx/contents/$HDR/blokk.yml"
# scen <nr> <navn> <forventet-exit> <fil> <status> <patch-eller-"-">
scen() {
  local nr="$1" navn="$2" ons="$3" fil="$4" status="$5" patch="$6" ut2 code2
  if [ "$patch" = "-" ]; then
    jq -n --arg f "$HDR/$fil" --arg s "$status" '[{filename:$f,status:$s}]' > "$TMP/fx/files-$nr.json"
  else
    jq -n --arg f "$HDR/$fil" --arg s "$status" --arg p "$patch" '[{filename:$f,status:$s,patch:$p}]' > "$TMP/fx/files-$nr.json"
  fi
  rm -rf "$TMP/ut$nr"; mkdir -p "$TMP/ut$nr"
  PR_NUMMER="$nr" UT="$TMP/ut$nr" PATH="$TMP/bin:$PATH" bash "$HENT" > /dev/null 2>&1 || { echo "FEILET: $navn (hent-endrede feilet)"; exit 1; }
  local a=()
  while IFS= read -r l; do a+=("$l"); done < "$TMP/ut$nr/.liste"
  ut2="$(cd "$TMP/ut$nr" && node "$SJEKK" "${a[@]}" 2>&1)"; code2=$?
  [ "$code2" = "$ons" ] || { echo "FEILET: $navn (exit $code2, ønsket $ons)"; echo "$ut2"; exit 1; }
  echo "  ok: $navn"; ok=$((ok+1))
}
scen 11 "endret fil der bare uses-linja er endret og fila har bar ubuntu-latest: grønn" 0 sik.yml modified \
  $'@@ -2,3 +2,3 @@\n   runner:\n-    uses: org/ci/.github/workflows/velg-runner.yml@GAMMEL\n+    uses: org/ci/.github/workflows/velg-runner.yml@NY\n   bygg:'
scen 12 "samme fil der runs-on-linja er endret til ubuntu-latest: rød" 1 sik.yml modified \
  $'@@ -4,3 +4,3 @@\n   bygg:\n-    runs-on: self-hosted\n+    runs-on: ubuntu-latest\n     steps:'
scen 13 "ny fil med bar ubuntu-latest: rød (alle linjer er lagt til)" 1 sik.yml added \
  $'@@ -0,0 +1,7 @@\n+jobs:\n+  runner:\n+    uses: org/ci/.github/workflows/velg-runner.yml@NY\n+  bygg:\n+    runs-on: ubuntu-latest\n+    steps:\n+      - run: x'
scen 14 "endret fil uten patch (stor diff) sjekkes i sin helhet: rød" 1 sik.yml modified -
scen 15 "blokkform: bare listelinja er endret til ubuntu-latest: rød" 1 blokk.yml modified \
  $'@@ -3,3 +3,3 @@\n     runs-on:\n-      - self-hosted\n+      - ubuntu-latest\n     steps: []'
scen 16 "blokkform: annen linje endret, runs-on-listen urørt: grønn" 0 blokk.yml modified \
  $'@@ -4,2 +4,2 @@\n       - ubuntu-latest\n-    steps: [1]\n+    steps: []'
scen 17 "kun slettede linjer (ingen + i patchen): grønn" 0 sik.yml modified \
  $'@@ -4,4 +4,3 @@\n   bygg:\n-    # gammel kommentar\n     runs-on: ubuntu-latest\n     steps:'

printf '%s\n' 'jobs:
  a:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb # main
    permissions:
      contents: read' > "$TMP/fx/contents/$HDR/pinn.yml"
scen 24 "SHA-bytte med kommentar og with.runs-on slettet på slutten av jobben: rød" 1 pinn.yml modified \
  $'@@ -3 +3 @@\n-    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # main\n+    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb # main\n@@ -6,3 +5,0 @@\n-  # Valg av runner for jobben\n-    with:\n-      runs-on: self-hosted'
scen 18 "Renovate oppdaterer bare pinnen på et eksisterende kall uten runs-on: grønn" 0 pinn.yml modified \
  $'@@ -2,4 +2,4 @@\n   a:\n-    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # main\n+    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb # main\n     permissions:\n       contents: read'
scen 21 "SHA-bytte med with.runs-on slettet i samme jobb: rød" 1 pinn.yml modified \
  $'@@ -2,6 +2,4 @@\n   a:\n-    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # gammel pinn\n+    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb # main\n     permissions:\n       contents: read\n-    with:\n-      runs-on: self-hosted'
scen 22 "SHA-bytte med with.runs-on slettet i en egen hunk: rød" 1 pinn.yml modified \
  $'@@ -3 +3 @@\n-    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # gammel pinn\n+    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb # main\n@@ -6,2 +5,0 @@\n-    with:\n-      runs-on: self-hosted'
scen 23 "SHA-bytte med en annen jobb slettet: rød" 1 pinn.yml modified \
  $'@@ -3 +3 @@\n-    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # gammel pinn\n+    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb # main\n@@ -6,2 +5,0 @@\n-  b:\n-    runs-on: self-hosted'
scen 25 "SHA-bytte med endret kommentar på uses-linja: rød" 1 pinn.yml modified \
  $'@@ -3 +3 @@\n-    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # gammel pinn\n+    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb # main'
scen 19 "bytte til en annen gjenbrukbar workflow uten runs-on: rød" 1 pinn.yml modified \
  $'@@ -2,4 +2,4 @@\n   a:\n-    uses: Framtidmedia-no/ci-workflows/.github/workflows/ssrf-drift.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n+    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb # main\n     permissions:\n       contents: read'
scen 20 "runner-unntaket fjernes samtidig med pinnen: rød" 1 pinn.yml modified \
  $'@@ -2,4 +2,4 @@\n   a:\n-    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa # hostet: begrunnelse\n+    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb # main\n     permissions:\n       contents: read'

printf '%s\n' 'jobs:
  a:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
  b:
    uses: Framtidmedia-no/ci-workflows/.github/workflows/supabase-live-drift.yml@dddddddddddddddddddddddddddddddddddddddd' > "$TMP/fx/contents/$HDR/flere-pinner.yml"
scen 26 "to rene SHA-bytter i samme workflow: grønn" 0 flere-pinner.yml modified \
  $'@@ -2,4 +2,4 @@\n   a:\n-    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n+    uses: Framtidmedia-no/ci-workflows/.github/workflows/sikkerhet.yml@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n   b:\n-    uses: Framtidmedia-no/ci-workflows/.github/workflows/supabase-live-drift.yml@cccccccccccccccccccccccccccccccccccccccc\n+    uses: Framtidmedia-no/ci-workflows/.github/workflows/supabase-live-drift.yml@dddddddddddddddddddddddddddddddddddddddd'

# --- FRA-3259: hostet runner som kommer inn via gjenbrukte arbeidsflyter ---
C=Framtidmedia-no/ci-workflows/.github/workflows

fil medwith 'jobs:
  a:
    uses: '"$C"'/supabase-test.yml@abc
    with:
      runs-on: '"'"'"ubuntu-latest"'"'"''
kjor "with.runs-on med bar hostet etikett feiler" 1 "line=5" "$W/medwith.yml"

fil medvalg 'jobs:
  a:
    uses: '"$C"'/sikkerhet.yml@abc
    with:
      fail-on-osv: true
      runs-on: ${{ vars.CI_RUNS_ON || '"'"'"ubuntu-latest"'"'"' }}
  b:
    uses: '"$C"'/supabase-live-drift.yml@abc
    with:
      runs-on: ${{ needs.runner.outputs.etiketter }}
  c:
    uses: '"$C"'/lint-gate.yml@abc'
kjor "with.runs-on med runner-valg passerer, og lint-gate trenger det ikke" 0 - "$W/medvalg.yml"

fil utenwith 'jobs:
  a:
    uses: '"$C"'/sikkerhet.yml@abc # main
    permissions:
      contents: read
  b:
    uses: '"$C"'/supabase-live-drift.yml@abc
    with:
      miljo: prd'
kjor "sikkerhet og live-drift uten with.runs-on feiler (2 feil)" 1 "2 feil" "$W/utenwith.yml"
kjor "uses-linja rapporteres" 1 "line=3" "$W/utenwith.yml"

fil utenwithhostet 'jobs:
  a:
    # hostet: offentlig repo, gratis minutter
    uses: '"$C"'/sikkerhet.yml@abc'
kjor "# hostet: over uses-linja passerer" 0 - "$W/utenwithhostet.yml"

fil standard 'on:
  workflow_call:
    inputs:
      runs-on:
        type: string
        default: '"'"'"ubuntu-latest"'"'"'
      annet:
        default: ubuntu-latest
jobs:
  a:
    runs-on: ${{ fromJSON(inputs.runs-on) }}'
kjor "hostet standardverdi på input runs-on feiler (1 feil)" 1 "1 feil" "$W/standard.yml"
kjor "standardverdi-linja rapporteres" 1 "line=6" "$W/standard.yml"

fil standardtom 'on:
  workflow_call:
    inputs:
      runs-on:
        type: string
        default: '"''"'
jobs:
  a:
    runs-on: ${{ fromJSON(inputs.runs-on || vars.CI_RUNS_ON) }}'
kjor "tom standardverdi passerer" 0 - "$W/standardtom.yml"

# Påkrevde arbeidsflyter fra organisasjonens regelsett har kilden i .github/paakrevd/ (FRA-3259).
mkdir -p "$TMP/fx/contents/.github/paakrevd"
printf 'jobs:\n  a:\n    runs-on: ubuntu-latest\n' > "$TMP/fx/contents/.github/paakrevd/krav.yml"
jq -n '[{filename:".github/paakrevd/krav.yml",status:"added"}]' > "$TMP/fx/files-30.json"
mkdir -p "$TMP/ut30"
PR_NUMMER=30 UT="$TMP/ut30" PATH="$TMP/bin:$PATH" bash "$HENT" > /dev/null 2>&1 || { echo "FEILET: hent-endrede (paakrevd)"; exit 1; }
[ "$(cat "$TMP/ut30/.liste")" = ".github/paakrevd/krav.yml" ] || { echo "FEILET: .github/paakrevd/ hentes ikke"; cat "$TMP/ut30/.liste"; exit 1; }
echo "  ok: påkrevd arbeidsflyt i .github/paakrevd/ sjekkes"; ok=$((ok+1))

echo "runner-vakt-hostet: $ok sjekker ok"
