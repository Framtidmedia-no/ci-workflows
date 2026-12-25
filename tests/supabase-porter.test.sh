#!/usr/bin/env bash
# Selvtest for portsikkerheten (FRA-2339): trekker «start»-skriptet ut av actionen supabase-start-portsikker og «rydd»-skriptet ut av
# supabase-stopp-portsikker, og kjører dem mot falske supabase/docker-kommandoer. Ingen Docker eller nettverk trengs.
# Sjekker også outputs og miljøvariabler, at supabase-test.yml bruker actionene, og at runs-on bruker hele FRA-2060-vakten.
set -uo pipefail
RAD="$(cd "$(dirname "$0")/.." && pwd)"
WF="$RAD/.github/workflows/supabase-test.yml"
S_START="$RAD/.github/actions/supabase-start-portsikker/start.sh"
S_STOPP="$RAD/.github/actions/supabase-stopp-portsikker/stopp.sh"
A_START="$RAD/.github/actions/supabase-start-portsikker/action.yml"
A_STOPP="$RAD/.github/actions/supabase-stopp-portsikker/action.yml"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
ok=0
feil() { echo "FEILET: $*" >&2; exit 1; }
bestatt() { echo "  ok: $1"; ok=$((ok+1)); }
# Skriptene i actionene (kilden) uten de tre kommentarlinjene øverst.
tail -n +4 "$S_START" > "$TMP/start.sh"; tail -n +4 "$S_STOPP" > "$TMP/rydd.sh"
[ -s "$TMP/start.sh" ] && [ -s "$TMP/rydd.sh" ] || feil "fant ikke start.sh/stopp.sh"
# Innlinet logikk i supabase-test.yml (kallerens SHA-pin dekker den): fjern innrykket til markørlinjen.
inline() { awk -v m="$1" '$0 ~ ">>> " m {f=1; match($0, /^ */); ind=RLENGTH; next} $0 ~ "<<< " m {f=0} f {print substr($0, ind + 1)}' "$WF"; }
inline start > "$TMP/inline-start.sh"; inline rydd > "$TMP/inline-rydd.sh"
[ -s "$TMP/inline-start.sh" ] && [ -s "$TMP/inline-rydd.sh" ] || feil "fant ikke innlinet start/rydd i supabase-test.yml"
cmp -s "$TMP/start.sh" "$TMP/inline-start.sh" || { diff "$TMP/start.sh" "$TMP/inline-start.sh" | head -10 >&2; feil "innlinet start i supabase-test.yml er ikke identisk med start.sh"; }
cmp -s "$TMP/rydd.sh" "$TMP/inline-rydd.sh" || { diff "$TMP/rydd.sh" "$TMP/inline-rydd.sh" | head -10 >&2; feil "innlinet rydd i supabase-test.yml er ikke identisk med stopp.sh"; }
bestatt "innlinet start/rydd i supabase-test.yml er identisk med start.sh/stopp.sh i actionene"
grep -q 'bash "$GITHUB_ACTION_PATH/start.sh"' "$A_START" || feil "start-actionen kjører ikke start.sh via GITHUB_ACTION_PATH"
grep -q 'bash "$GITHUB_ACTION_PATH/stopp.sh"' "$A_STOPP" || feil "stopp-actionen kjører ikke stopp.sh via GITHUB_ACTION_PATH"
! grep -qE '^\s*(repository|ref):.*(guard-ref|main)' "$WF" || feil "supabase-test.yml henter kjørbar kode fra en foranderlig ref"
! grep -q 'uses: ./.ci-workflows' "$WF" || feil "supabase-test.yml kjører kode utenfor kallerens pin"
! grep -rqE 'ci-workflows/\.github/actions/[a-z-]+@(main|master)' "$RAD/.github" "$RAD/README.md" || feil "@main brukt for kjørbar kode"
bestatt "actionene kjører skript via GITHUB_ACTION_PATH, ingen kjørbar kode hentes fra foranderlig ref"
ok_start=1
# --- 1. runs-on: samme vakt som velg-runner.yml (alt foran «&& 'ubuntu-latest' ||») og vars.CI_RUNS_ON-fallback
vakt() { grep -E "^\s*runs-on: \\$\{\{ \(" "$1" | head -1 | sed -E "s/.* runs-on: \\$\{\{ \((.*)\) && 'ubuntu-latest' \|\|.*/\1/"; }
v_velg="$(vakt "$RAD/.github/workflows/velg-runner.yml")"
v_pg="$(vakt "$WF")"
[ -n "$v_velg" ] || feil "fant ikke vakten i velg-runner.yml"
[ "$v_velg" = "$v_pg" ] || feil "runs-on-vakten i supabase-test.yml avviker fra velg-runner.yml"
grep -q "fromJSON(inputs.runs-on || vars.CI_RUNS_ON || '\"ubuntu-latest\"')" "$WF" || feil "runs-on mangler fallback-kjeden"
bestatt "runs-on har hele FRA-2060-vakten og vars.CI_RUNS_ON-fallback"

# --- 1b. supabase-test.yml har ikke egen duplisert logikk utover den innlinede kopien
grep -A2 'Rydd opp Supabase-containere' "$WF" | grep -q 'if: ${{ always() }}' || feil "opprydding mangler if: always()"
bestatt "opprydding kjører i always()"

# --- 1c. jobbene som starter Supabase henter images fra ghcr.io, ikke anonymt fra ECR («Data limit exceeded» på egne runnere)
reg="SUPABASE_INTERNAL_IMAGE_REGISTRY: \${{ vars.SUPABASE_IMAGE_REGISTRY || 'ghcr.io' }}"
jobb() { awk -v j="  $2:" '$0 == j {f=1; next} f && /^  [a-zA-Z0-9_-]+:/ {f=0} f' "$1"; }
jobb "$WF" pgtap | grep -F "      $reg" >/dev/null || feil "pgtap-jobben i supabase-test.yml setter ikke image-registeret på jobbnivå"
# action-fixture skal IKKE sette det selv: den beviser at start-actionen gjør det (også for senere steg).
! jobb "$RAD/.github/workflows/selvtest-supabase.yml" action-fixture | grep -E '^ +SUPABASE_INTERNAL_IMAGE_REGISTRY:' >/dev/null || feil "action-fixture setter image-registeret selv og tester dermed ikke actionen"
grep -qF 'SB_IMAGE_REGISTRY: ${{ inputs.image-registry }}' "$A_START" || feil "start-actionen sender ikke image-registry-input til start.sh"
bestatt "jobbene som starter Supabase bruker ghcr.io (kan overstyres med vars.SUPABASE_IMAGE_REGISTRY)"

# --- falske kommandoer
mkdir -p "$TMP/bin"
cat > "$TMP/bin/supabase" <<'FAKE'
#!/usr/bin/env bash
echo "supabase $*" >> "$LOGG"
[ "$1" != start ] || echo "${SUPABASE_INTERNAL_IMAGE_REGISTRY:-}" > "$LOGG.reg"
if [ "$1" = --version ]; then echo "${FAKE_VERSJON:-3.4.0}"; exit 0; fi
if [ "$1" = status ]; then
  [ -z "${UTEN_NOKLER:-}" ] || exit 0
  echo 'API_URL="http://127.0.0.1:54321"'
  echo 'ANON_KEY="anon.test.nokkel"'
  echo 'SERVICE_ROLE_KEY="service.test.nokkel"'
  exit 0
fi
if [ "$1" = start ]; then
  n=$(cat "$TMP_TELLER" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$TMP_TELLER"
  [ "$n" -gt "${FEIL_FOR_START:-0}" ] || exit 1
fi
exit 0
FAKE
cat > "$TMP/bin/docker" <<'FAKE'
#!/usr/bin/env bash
echo "docker $*" >> "$LOGG"
case "$*" in
  *--format*) printf '%s' "${FAKE_ETIKETTER:-}" ;;
  "ps -aq"*) if [ -z "${FAKE_KUN_LABEL:-}" ] || [ "${4#label=com.supabase.cli.project=}" = "$FAKE_KUN_LABEL" ]; then echo "c1"; echo "c2"; fi ;;
  "network ls"*) echo "n1" ;;
  "volume ls"*) echo "v1" ;;
esac
exit 0
FAKE
chmod +x "$TMP/bin/supabase" "$TMP/bin/docker"

lag_prosjekt() { # $1 = navn, config fra stdin
  rm -rf "${TMP:?}/$1"; mkdir -p "$TMP/$1/supabase"; cat > "$TMP/$1/supabase/config.toml"
}
kjor_start() { # $1 = prosjekt, $2 = antall feil før start lykkes
  : > "$TMP/logg"; rm -f "$TMP/teller"; : > "$TMP/gh_env"
  : > "$TMP/gh_utdata"
  ( cd "$TMP/$1" && SUPABASE_INTERNAL_IMAGE_REGISTRY="${KALLER_REG:-}" SB_IMAGE_REGISTRY="${INPUT_REG:-}" PATH="$TMP/bin:$PATH" LOGG="$TMP/logg" TMP_TELLER="$TMP/teller" FEIL_FOR_START="${2:-0}" GITHUB_OUTPUT="$TMP/gh_utdata" \
    SB_EKSKLUDER="${EKSKLUDER-studio,imgproxy,vector,edge-runtime,logflare,supavisor,mailpit,postgres-meta}" SB_FORSOK="${FORSOK:-3}" \
    GITHUB_REPOSITORY="${REPO:-Framtidmedia-no/Norbruk}" RUNNER_NAME="${RUNNER:-framtid-ci-2-e1}" GITHUB_RUN_ID="${RUNID:-123}" GITHUB_RUN_ATTEMPT="${ATT:-2}" GITHUB_ENV="$TMP/gh_env" RUNNER_TEMP="$TMP" \
    bash "$TMP/start.sh" ) > "$TMP/ut" 2>&1
}
porter() { grep -E '^(port|shadow_port|smtp_port|pop3_port|inspector_port) = ' "$1/supabase/config.toml" | sed -E 's/.* = //'; }

# --- 2. config uten noen porter (som fixturen): api og db får egne porter, project_id settes
lag_prosjekt a <<'T'
project_id = "fixture-gronn"

[db]
major_version = 17

[analytics]
enabled = false
T
kjor_start a || { cat "$TMP/ut" >&2; feil "start feilet på config uten porter"; }
grep -q '^project_id = "Norbruk-123-2-' "$TMP/a/supabase/config.toml" || feil "project_id ble ikke satt unikt"
[ "$(grep -c '^project_id' "$TMP/a/supabase/config.toml")" = 1 ] || feil "flere project_id"
grep -q '^major_version = 17' "$TMP/a/supabase/config.toml" || feil "major_version mistet"
[ "$(grep -c '^\[db\]' "$TMP/a/supabase/config.toml")" = 1 ] || feil "[db] duplisert"
[ "$(grep -c '^\[api\]' "$TMP/a/supabase/config.toml")" = 1 ] || feil "[api] ble ikke lagt til"
grep -q '^shadow_port = ' "$TMP/a/supabase/config.toml" || feil "shadow_port mangler"
grep -q 'supabase start -x studio,imgproxy,vector,edge-runtime,logflare,supavisor,mailpit,postgres-meta' "$TMP/logg" || feil "feil ekskluderingsliste"
grep -q 'SB_PROJECT_ID=Norbruk-123-2-' "$TMP/gh_env" || feil "SB_PROJECT_ID ikke satt i GITHUB_ENV"
bestatt "config uten porter: project_id og api/db-porter injisert"

# --- 3. config med faste porter (som Norbruk/publify): alle erstattes, ingen duplikater, resten urørt
lag_prosjekt b <<'T'
project_id = "nor-gruppen"

[api]
enabled = true
port = 58421
extra_search_path = ["public"]

[db]
port = 58422
shadow_port = 58420
major_version = 17

[db.pooler]
enabled = false
port = 58429

[studio]
enabled = true
port = 58423

[local_smtp]
enabled = true
port = 58424

[analytics]
enabled = true
port = 58427

[edge_runtime]
inspector_port = 58483

[auth]
site_url = "http://127.0.0.1:3000"
additional_redirect_urls = ["https://127.0.0.1:3000"]
T
kjor_start b || { cat "$TMP/ut" >&2; feil "start feilet på config med porter"; }
for gammel in 58421 58422 58420 58429 58423 58424 58427 58483; do
  ! grep -q "$gammel" "$TMP/b/supabase/config.toml" || feil "gammel port $gammel er ikke erstattet"
done
[ "$(porter "$TMP/b" | wc -l | tr -d ' ')" = 8 ] || feil "forventet 8 portlinjer (api, db 2, pooler, studio, smtp, analytics, inspector), fikk $(porter "$TMP/b" | wc -l)"
[ "$(porter "$TMP/b" | sort -u | wc -l | tr -d ' ')" = 8 ] || feil "portene er ikke unike"
porter "$TMP/b" | while read -r p; do [ "$p" -ge 20000 ] && [ "$p" -lt 32000 ] || exit 1; done || feil "port utenfor 20000-31999"
grep -q '^extra_search_path = \["public"\]' "$TMP/b/supabase/config.toml" || feil "annen verdi i [api] ble rørt"
grep -q '^additional_redirect_urls = \["https://127.0.0.1:3000"\]' "$TMP/b/supabase/config.toml" || feil "auth ble rørt"
grep -q '^site_url = ' "$TMP/b/supabase/config.toml" || feil "site_url mistet"
bestatt "config med faste porter: alle erstattet med unike porter i 20000-31999, annet urørt"

# --- 4. to kjøringer får forskjellig prosjekt-id og porter
kjor_start a; id1="$(grep -o 'SB_PROJECT_ID=.*' "$TMP/gh_env")"; p1="$(porter "$TMP/a" | tr '\n' ' ')"
kjor_start a; id2="$(grep -o 'SB_PROJECT_ID=.*' "$TMP/gh_env")"; p2="$(porter "$TMP/a" | tr '\n' ' ')"
[ "$id1" != "$id2" ] || feil "to kjøringer fikk samme prosjekt-id"
[ "$p1" != "$p2" ] || feil "to kjøringer fikk samme porter"
bestatt "to kjøringer får ulik prosjekt-id og ulike porter"

# --- 5. start feiler to ganger (portkollisjon): prøver på nytt med nye porter og stopper egne rester
lag_prosjekt c < "$TMP/a/supabase/config.toml"
kjor_start c 2 || { cat "$TMP/ut" >&2; feil "start skulle lykkes på forsøk 3"; }
[ "$(grep -c '^supabase start' "$TMP/logg")" = 3 ] || feil "forventet 3 start-forsøk"
[ "$(grep -c '^supabase stop --no-backup --project-id Norbruk-123-2-' "$TMP/logg")" = 2 ] || feil "forventet stopp etter hvert mislykket forsøk"
bestatt "start prøves på nytt (3 forsøk) og rydder mellom forsøkene"

# --- 5b. hvert mislykket forsøk rydder sin egen stack etter label (containere, nettverk, volumer) FØR neste forsøk (FRA-2463)
awk '/^supabase start/ {n++} /^docker rm -f -v c1 c2/ {print n}' "$TMP/logg" | tr '\n' ' ' | grep -q '^1 2 $' || feil "mislykket forsøk 1 og 2 skulle fjerne containere etter label før neste forsøk"
[ "$(grep -c '^docker network rm n1' "$TMP/logg")" = 2 ] && [ "$(grep -c '^docker volume rm -f v1' "$TMP/logg")" = 2 ] || feil "mislykkede forsøk skulle fjerne nettverk og volumer etter label"
[ "$(grep -c '^docker ps -aq --filter label=com.supabase.cli.project=Norbruk-123-2-' "$TMP/logg")" = 2 ] || feil "label-filteret skulle bruke jobbens project_id"
bestatt "mislykket forsøk rydder egne containere, nettverk og volumer etter label før neste forsøk"

# --- 5c. project_id: <repo>-<run_id>-<attempt>-<8 hex>, aldri over 40 tegn (CLI kutter project_id til 40 i label/navn, FRA-2463)
kjor_start a
id="$(sed -n 's/^SB_PROJECT_ID=//p' "$TMP/gh_env")"
printf '%s' "$id" | grep -qE '^Norbruk-123-2-[0-9a-f]{8}$' || feil "project_id har ikke formatet <repo>-<run>-<attempt>-<8 hex>: $id"
[ "$(sed -n 's/^SB_PROJECT_PREFIKS=//p' "$TMP/gh_env")" = "Norbruk-123-2-" ] || feil "SB_PROJECT_PREFIKS mangler eller er feil"
REPO=Framtidmedia-no/framtidmedia-no-mobile-dashboard RUNID=48194258855 ATT=10 kjor_start a
id="$(sed -n 's/^SB_PROJECT_ID=//p' "$TMP/gh_env")"
[ "${#id}" -le 40 ] || feil "project_id over 40 tegn (${#id}): $id"
printf '%s' "$id" | grep -qE '^f[A-Za-z0-9_.-]*-48194258855-10-[0-9a-f]{8}$' || feil "langt reponavn: feil format på $id"
[ "$(sed -n 's/^SB_PROJECT_PREFIKS=//p' "$TMP/gh_env")" = "${id%????????}" ] || feil "prefiks er ikke id uten hex-suffiks"
REPO="Framtidmedia-no/Espeland-Dashboard-med-svaert-langt-navn" RUNID=48194258855 ATT=1 kjor_start a
id="$(sed -n 's/^SB_PROJECT_ID=//p' "$TMP/gh_env")"
[ "${#id}" -le 40 ] || feil "project_id over 40 tegn (${#id}): $id"
REPO="x/_9 tall&navn" kjor_start a
id="$(sed -n 's/^SB_PROJECT_ID=//p' "$TMP/gh_env")"
printf '%s' "$id" | grep -qE '^[A-Za-z][A-Za-z0-9_.-]*$' || feil "project_id skal starte med bokstav og bare ha gyldige tegn: $id"
( unset RUNNER_NAME; cd "$TMP/a" && PATH="$TMP/bin:$PATH" LOGG="$TMP/logg" TMP_TELLER="$TMP/teller" GITHUB_OUTPUT="$TMP/gh_utdata" SB_EKSKLUDER= SB_FORSOK=1 GITHUB_REPOSITORY=x/Norbruk GITHUB_RUN_ID=5 GITHUB_RUN_ATTEMPT=1 GITHUB_ENV="$TMP/gh_env" RUNNER_TEMP="$TMP" bash "$TMP/start.sh" ) > /dev/null 2>&1
grep -qE '^SB_PROJECT_ID=Norbruk-5-1-[0-9a-f]{8}$' "$TMP/gh_env" || feil "uten RUNNER_NAME skulle id-en fortsatt ha formatet"
bestatt "project_id er høyst 40 tegn, starter med bokstav, har gyldige tegn og prefiks eksponeres som SB_PROJECT_PREFIKS"

# --- 6. start feiler alltid: jobben feiler
kjor_start c 9 && feil "start skulle feilet etter 3 forsøk"
[ "$(grep -c '^supabase start' "$TMP/logg")" = 3 ] || feil "ikke akkurat 3 forsøk"
bestatt "vedvarende feil gir feilet jobb etter 3 forsøk"

# --- 6b. forsok-input styrer antall forsøk
FORSOK=2 kjor_start c 9 && feil "start skulle feilet etter 2 forsøk"
[ "$(grep -c '^supabase start' "$TMP/logg")" = 2 ] || feil "forsok=2 ga ikke akkurat 2 forsøk"
FORSOK=abc kjor_start c && feil "ugyldig forsok skulle feilet"
bestatt "forsok-input styrer antall forsøk, ugyldig verdi avvises"

# --- 6c. ekskluder-input: egen liste (mailpit med) og tom liste (start alt)
EKSKLUDER=studio,imgproxy,vector kjor_start c || feil "start med egen ekskluderliste feilet"
grep -q '^supabase start -x studio,imgproxy,vector$' "$TMP/logg" || feil "egen ekskluderliste ble ikke brukt"
EKSKLUDER= kjor_start c || feil "start uten ekskludering feilet"
grep -q '^supabase start$' "$TMP/logg" || feil "tom ekskluderliste skulle gi «supabase start» uten -x"
bestatt "ekskluder-input: egen liste og tom liste (start alt)"

# --- 6d. outputs og miljøvariabler: porter, URL-er og nøkler
lag_prosjekt e <<'T'
project_id = "nor-gruppen"

[api]
port = 58421

[db]
port = 58422
T
kjor_start e || { cat "$TMP/ut" >&2; feil "start feilet for output-test"; }
ut() { sed -n "s/^$1=//p" "$TMP/gh_utdata"; }
env_() { sed -n "s/^$1=//p" "$TMP/gh_env"; }
cfgport() { awk -v s="$1" -v k="$2" '/^\[/ {sec=$0; gsub(/[\[\]]/, "", sec)} sec == s && $1 == k {print $3}' "$TMP/e/supabase/config.toml"; }
[ "$(ut api-port)" = "$(cfgport api port)" ] || feil "output api-port er ikke porten i config.toml"
[ "$(ut db-port)" = "$(cfgport db port)" ] || feil "output db-port er ikke porten i config.toml"
[ "$(ut shadow-port)" = "$(cfgport db shadow_port)" ] || feil "output shadow-port er ikke porten i config.toml"
[ "$(ut studio-port)" = "$(cfgport studio port)" ] || feil "output studio-port er ikke porten i config.toml"
[ -n "$(ut inbucket-port)" ] && [ -n "$(ut pooler-port)" ] || feil "inbucket-port/pooler-port mangler"
[ "$(ut api-url)" = "http://127.0.0.1:$(ut api-port)" ] || feil "api-url stemmer ikke med porten"
forventet_db="postgresql://postgres:$(printf 'postgres')@127.0.0.1:$(ut db-port)/postgres"
[ "$(ut db-url)" = "$forventet_db" ] || feil "db-url stemmer ikke med porten"
[ "$(ut studio-url)" = "http://127.0.0.1:$(ut studio-port)" ] || feil "studio-url stemmer ikke med porten"
[ "$(ut inbucket-url)" = "http://127.0.0.1:$(ut inbucket-port)" ] || feil "inbucket-url stemmer ikke med porten"
[ "$(ut anon-key)" = "anon.test.nokkel" ] && [ "$(ut service-role-key)" = "service.test.nokkel" ] || feil "nøklene fra supabase status mangler i outputs"
[ "$(ut original-project-id)" = "nor-gruppen" ] || feil "original-project-id mangler (seed-skript trenger stack-navnet)"
case "$(ut project-id)" in Norbruk-123-2-*) ;; *) feil "project-id-output er ikke det unike id-et" ;; esac
[ "$(env_ SUPABASE_URL)" = "$(ut api-url)" ] || feil "SUPABASE_URL i miljøet avviker"
[ "$(env_ SUPABASE_DB_URL)" = "$(ut db-url)" ] || feil "SUPABASE_DB_URL i miljøet avviker"
[ "$(env_ SUPABASE_ANON_KEY)" = "anon.test.nokkel" ] || feil "SUPABASE_ANON_KEY i miljøet mangler"
[ "$(env_ SUPABASE_SERVICE_ROLE_KEY)" = "service.test.nokkel" ] || feil "SUPABASE_SERVICE_ROLE_KEY i miljøet mangler"
for k in API DB STUDIO INBUCKET; do
  lc="$(printf '%s' "$k" | tr 'A-Z' 'a-z')-port"
  [ "$(env_ SUPABASE_${k}_PORT)" = "$(ut "$lc")" ] || feil "SUPABASE_${k}_PORT i miljøet avviker fra output $lc"
done
grep -q '::add-mask::service.test.nokkel' "$TMP/ut" || feil "service_role-nøkkelen ble ikke maskert"
bestatt "outputs og miljøvariabler: porter, URL-er, nøkler og opprinnelig project_id"

# --- 6d2. manglende tjenesteseksjoner får egne porter (ellers kolliderer standardportene når tjenesten ikke er ekskludert)
for sek in db.pooler studio analytics edge_runtime local_smtp; do
  grep -q "^\[$sek\]" "$TMP/e/supabase/config.toml" || feil "seksjonen [$sek] ble ikke lagt til med egen port"
done
! grep -q '^\[inbucket\]' "$TMP/e/supabase/config.toml" || feil "CLI 3.x avviser [inbucket]"
[ "$(porter "$TMP/e" | sort -u | wc -l | tr -d ' ')" = "$(porter "$TMP/e" | wc -l | tr -d ' ')" ] || feil "portene i config uten seksjoner er ikke unike"
lag_prosjekt f <<'T'
project_id = "gammel-cli"
T
FAKE_VERSJON=2.115.0 kjor_start f || feil "start feilet med CLI 2.x"
grep -q '^\[inbucket\]' "$TMP/f/supabase/config.toml" && grep -q '^smtp_port = ' "$TMP/f/supabase/config.toml" || feil "CLI 2.x skulle få [inbucket] med smtp_port"
! grep -q '^\[local_smtp\]' "$TMP/f/supabase/config.toml" || feil "CLI 2.x skulle ikke få [local_smtp]"
bestatt "manglende seksjoner (pooler, studio, analytics, edge_runtime, e-post) får egne porter; [inbucket] for CLI 2.x, [local_smtp] for 3.x"

# --- 6e. manglende nøkler fra supabase status gir tydelig feil
UTEN_NOKLER=1 kjor_start c && feil "skulle feilet uten nøkler fra supabase status"
grep -q 'anon- og service_role-nøkkel' "$TMP/ut" || feil "mangler tydelig feilmelding for manglende nøkler"
bestatt "manglende nøkler fra supabase status gir tydelig feil"

# --- 6f. auth av i config.toml (FRA-1838): `supabase status` gir ingen nøkler, og det skal ikke feile; nøklene står tomme
lag_prosjekt g <<'T'
project_id = "auth-av"

[auth]
enabled = false

[storage]
enabled = false
T
UTEN_NOKLER=1 kjor_start g || { cat "$TMP/ut" >&2; feil "start skulle lykkes uten nøkler når [auth] enabled = false"; }
[ -z "$(ut anon-key)" ] && [ -z "$(ut service-role-key)" ] || feil "nøkler skulle stå tomme med auth av"
[ -z "$(env_ SUPABASE_ANON_KEY)" ] && [ -z "$(env_ SUPABASE_SERVICE_ROLE_KEY)" ] || feil "miljønøkler skulle stå tomme med auth av"
! grep -q '::add-mask::' "$TMP/ut" || feil "ingenting å maskere med auth av"
# kommentar og enabled i andre seksjoner skal ikke lure sjekken
lag_prosjekt h <<'T'
project_id = "auth-pa"

[storage]
enabled = false

[auth]
# enabled = false
enabled = true
T
UTEN_NOKLER=1 kjor_start h && feil "auth på og ingen nøkler skulle feilet"
lag_prosjekt i <<'T'
project_id = "auth-pa-eksplisitt"

[auth]
enabled = true
T
UTEN_NOKLER=1 kjor_start i && feil "auth enabled = true uten nøkler skulle feilet"
grep -q 'anon- og service_role-nøkkel' "$TMP/ut" || feil "mangler feilmelding for auth på"
bestatt "auth av: nøklene kreves ikke og står tomme; auth på (også eksplisitt): nøklene kreves fortsatt"

# --- 6g. image-register: ghcr.io som standard, for selve starten og for senere steg (GITHUB_ENV). Kallerens verdi vinner over input.
reg_sett() { # $1 = forventet verdi, $2 = tilfelle
  [ "$(cat "$TMP/logg.reg")" = "$1" ] || feil "$2: supabase start så «$(cat "$TMP/logg.reg")», ventet $1"
  [ "$(sed -n 's/^SUPABASE_INTERNAL_IMAGE_REGISTRY=//p' "$TMP/gh_env")" = "$1" ] || feil "$2: GITHUB_ENV mangler SUPABASE_INTERNAL_IMAGE_REGISTRY=$1"
}
kjor_start e || feil "start feilet (standardregister)"; reg_sett ghcr.io "uten noe satt"
INPUT_REG=speil.example kjor_start e || feil "start feilet (input)"; reg_sett speil.example "input image-registry"
KALLER_REG=kaller.example INPUT_REG=speil.example kjor_start e || feil "start feilet (kallerens verdi)"; reg_sett kaller.example "kallerens verdi"
bestatt "image-register: ghcr.io som standard, input og kallerens verdi kan overstyre"

# --- 7. config.toml mangler: tydelig feil
rm -rf "${TMP:?}/d"; mkdir -p "$TMP/d/supabase"
kjor_start d && feil "skulle feilet uten config.toml"
grep -q 'finnes ikke' "$TMP/ut" || feil "mangler tydelig feilmelding"
bestatt "manglende config.toml gir tydelig feil"

# --- 8. opprydding: bare egen id (label), aldri prune, gjenoppretter config
cp "$TMP/a/supabase/config.toml" "$TMP/a-for.toml"
kjor_start a
SB_PROJECT_ID="$(sed -n 's/^SB_PROJECT_ID=//p' "$TMP/gh_env")"
SB_CONFIG_ORIG="$(sed -n 's/^SB_CONFIG_ORIG=//p' "$TMP/gh_env")"
SB_CONFIG="$(sed -n 's/^SB_CONFIG=//p' "$TMP/gh_env")"
export SB_PROJECT_ID SB_CONFIG_ORIG SB_CONFIG
: > "$TMP/logg"
( cd "$TMP/a" && PATH="$TMP/bin:$PATH" LOGG="$TMP/logg" bash "$TMP/rydd.sh" ) > "$TMP/ut" 2>&1 || { cat "$TMP/ut" >&2; feil "rydd feilet"; }
grep -q "^supabase stop --no-backup --project-id $SB_PROJECT_ID\$" "$TMP/logg" || feil "rydd stoppet ikke riktig prosjekt"
grep -q "label=com.supabase.cli.project=$SB_PROJECT_ID" "$TMP/logg" || feil "rydd bruker ikke label-filter"
! grep -qE 'prune|--all' "$TMP/logg" || feil "rydd bruker prune eller --all på delt daemon"
grep -q '^docker rm -f -v c1 c2' "$TMP/logg" || feil "containere ble ikke fjernet"
grep -q '^docker network rm n1' "$TMP/logg" || feil "nettverk ble ikke fjernet"
grep -q '^docker volume rm -f v1' "$TMP/logg" || feil "volum ble ikke fjernet"
cmp -s "$TMP/a-for.toml" "$TMP/a/supabase/config.toml" || feil "config.toml ble ikke gjenopprettet"
bestatt "rydd fjerner bare egen id (label), aldri prune, og gjenoppretter config.toml"

# --- 8b. stopp rydder ALLE stacker fra denne jobben (alle forsøk), men ikke andres (FRA-2463)
kjor_start a
SB_PROJECT_ID="$(sed -n 's/^SB_PROJECT_ID=//p' "$TMP/gh_env")"; SB_PROJECT_PREFIKS="$(sed -n 's/^SB_PROJECT_PREFIKS=//p' "$TMP/gh_env")"
SB_CONFIG_ORIG="$(sed -n 's/^SB_CONFIG_ORIG=//p' "$TMP/gh_env")"; SB_CONFIG="$(sed -n 's/^SB_CONFIG=//p' "$TMP/gh_env")"
export SB_PROJECT_ID SB_PROJECT_PREFIKS SB_CONFIG_ORIG SB_CONFIG
: > "$TMP/logg"
export FAKE_ETIKETTER="${SB_PROJECT_PREFIKS}aaaaaaaa
${SB_PROJECT_PREFIKS}bbbbbbbb
${SB_PROJECT_PREFIKS}aaaaaaaa
Annen-999-1-framtid-ci-2-e1-cccccccc
"
( cd "$TMP/a" && PATH="$TMP/bin:$PATH" LOGG="$TMP/logg" bash "$TMP/rydd.sh" ) > "$TMP/ut" 2>&1 || { cat "$TMP/ut" >&2; feil "rydd feilet"; }
unset FAKE_ETIKETTER
for x in aaaaaaaa bbbbbbbb; do
  grep -q "^supabase stop --no-backup --project-id ${SB_PROJECT_PREFIKS}$x\$" "$TMP/logg" || feil "stopp rydder ikke forsøk-id $x"
  grep -q "label=com.supabase.cli.project=${SB_PROJECT_PREFIKS}$x" "$TMP/logg" || feil "stopp bruker ikke label for $x"
done
[ "$(grep -c "^supabase stop --no-backup --project-id ${SB_PROJECT_PREFIKS}aaaaaaaa\$" "$TMP/logg")" = 1 ] || feil "samme id ryddet flere ganger"
! grep -q 'Annen-999' "$TMP/logg" || feil "stopp rørte en annen jobbs stack"
grep -q "^supabase stop --no-backup --project-id $SB_PROJECT_ID\$" "$TMP/logg" || feil "stopp rydder ikke SB_PROJECT_ID"
unset SB_PROJECT_PREFIKS
bestatt "stopp rydder alle forsøk med jobbens prefiks (kjøring), aldri andres stacker"

# --- 8b2. stack fra en eldre start-action: id over 40 tegn, men CLI-en merket den med de første 40 (FRA-2463)
lang="Espeland-Dashboard-48194258855-1-2511914-4f27"
[ "${#lang}" -gt 40 ] || feil "testoppsett: id-en skulle være over 40 tegn"
: > "$TMP/logg"
( cd "$TMP/a" && PATH="$TMP/bin:$PATH" LOGG="$TMP/logg" FAKE_KUN_LABEL="${lang:0:40}" SB_PROJECT_ID="$lang" bash "$TMP/rydd.sh" ) > "$TMP/ut" 2>&1 || { cat "$TMP/ut" >&2; feil "rydd feilet"; }
grep -q "^docker ps -aq --filter label=com.supabase.cli.project=${lang:0:40}\$" "$TMP/logg" || feil "stopp ryddet ikke label kuttet til 40 tegn"
grep -q '^docker rm -f -v c1 c2' "$TMP/logg" || feil "stack med kuttet label ble ikke fjernet"
grep -q '^docker network rm n1' "$TMP/logg" && grep -q '^docker volume rm -f v1' "$TMP/logg" || feil "nettverk/volum med kuttet label ble ikke fjernet"
bestatt "stopp rydder også stack med label kuttet til 40 tegn"

# --- 8c. felles ryddefunksjon: identisk i start.sh og stopp.sh
fn() { awk '/^rydd_stack\(\) \{/ {f=1} f {print} f && /^\}/ {exit}' "$1"; }
[ -n "$(fn "$S_START")" ] && [ "$(fn "$S_START")" = "$(fn "$S_STOPP")" ] || feil "rydd_stack() mangler eller er ulik i start.sh og stopp.sh"
bestatt "rydd_stack() er identisk i start.sh og stopp.sh"

# --- 9. rydd uten start: hopper over
( unset SB_PROJECT_ID SB_CONFIG_ORIG SB_CONFIG; cd "$TMP/a" && PATH="$TMP/bin:$PATH" LOGG="$TMP/logg" bash "$TMP/rydd.sh" ) > "$TMP/ut" 2>&1 || feil "rydd uten start skulle gå greit"
bestatt "rydd uten start gjør ingenting"

echo "OK: $ok sjekker"
