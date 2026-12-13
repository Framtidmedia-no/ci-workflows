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
  repos/eier/repo/pulls/7/files*) jq -r "$uttrykk" "$FX/files.json" ;;
  repos/fork/repo/contents/*) f="${sti#repos/fork/repo/contents/}"; f="${f%%\?ref=*}"; cat "$FX/contents/$f" ;;
  *) echo "HTTP 404: $sti" >&2; exit 1 ;;
esac
GH
chmod +x "$TMP/bin/gh"
cat > "$TMP/fx/files.json" <<'J'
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

echo "runner-vakt-hostet: $ok sjekker ok"
