#!/usr/bin/env bash
# Selvtest for portsikkerheten i supabase-test.yml (FRA-2339): trekker «start»- og «rydd»-skriptene ut av workflowen og kjører
# dem mot falske supabase/docker-kommandoer. Ingen Docker eller nettverk trengs. Sjekker også at runs-on bruker hele FRA-2060-vakten.
set -uo pipefail
RAD="$(cd "$(dirname "$0")/.." && pwd)"
WF="$RAD/.github/workflows/supabase-test.yml"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
ok=0
feil() { echo "FEILET: $*" >&2; exit 1; }
bestatt() { echo "  ok: $1"; ok=$((ok+1)); }
trekk() { awk -v m="$1" '$0 ~ ">>> " m {f=1;next} $0 ~ "<<< " m {f=0} f' "$WF" | sed 's/^          //' > "$TMP/$1.sh"; [ -s "$TMP/$1.sh" ] || feil "fant ikke $1-skriptet"; }
trekk start; trekk rydd

# --- 1. runs-on: samme vakt som velg-runner.yml (alt foran «&& 'ubuntu-latest' ||») og vars.CI_RUNS_ON-fallback
vakt() { grep -E "^\s*runs-on: \\$\{\{ \(" "$1" | head -1 | sed -E "s/.* runs-on: \\$\{\{ \((.*)\) && 'ubuntu-latest' \|\|.*/\1/"; }
v_velg="$(vakt "$RAD/.github/workflows/velg-runner.yml")"
v_pg="$(vakt "$WF")"
[ -n "$v_velg" ] || feil "fant ikke vakten i velg-runner.yml"
[ "$v_velg" = "$v_pg" ] || feil "runs-on-vakten i supabase-test.yml avviker fra velg-runner.yml"
grep -q "fromJSON(inputs.runs-on || vars.CI_RUNS_ON || '\"ubuntu-latest\"')" "$WF" || feil "runs-on mangler fallback-kjeden"
bestatt "runs-on har hele FRA-2060-vakten og vars.CI_RUNS_ON-fallback"

# --- falske kommandoer
mkdir -p "$TMP/bin"
cat > "$TMP/bin/supabase" <<'FAKE'
#!/usr/bin/env bash
echo "supabase $*" >> "$LOGG"
if [ "$1" = start ]; then
  n=$(cat "$TMP_TELLER" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$TMP_TELLER"
  [ "$n" -gt "${FEIL_FOR_START:-0}" ] || exit 1
fi
exit 0
FAKE
cat > "$TMP/bin/docker" <<'FAKE'
#!/usr/bin/env bash
echo "docker $*" >> "$LOGG"
case "$1 $2" in
  "ps -aq") echo "c1"; echo "c2" ;;
  "network ls") echo "n1" ;;
  "volume ls") echo "v1" ;;
esac
exit 0
FAKE
chmod +x "$TMP/bin/supabase" "$TMP/bin/docker"

lag_prosjekt() { # $1 = navn, config fra stdin
  rm -rf "${TMP:?}/$1"; mkdir -p "$TMP/$1/supabase"; cat > "$TMP/$1/supabase/config.toml"
}
kjor_start() { # $1 = prosjekt, $2 = antall feil før start lykkes
  : > "$TMP/logg"; rm -f "$TMP/teller"; : > "$TMP/gh_env"
  ( cd "$TMP/$1" && PATH="$TMP/bin:$PATH" LOGG="$TMP/logg" TMP_TELLER="$TMP/teller" FEIL_FOR_START="${2:-0}" \
    GITHUB_REPOSITORY="Framtidmedia-no/Norbruk" GITHUB_RUN_ID=123 GITHUB_RUN_ATTEMPT=2 GITHUB_ENV="$TMP/gh_env" RUNNER_TEMP="$TMP" \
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

# --- 6. start feiler alltid: jobben feiler
kjor_start c 9 && feil "start skulle feilet etter 3 forsøk"
[ "$(grep -c '^supabase start' "$TMP/logg")" = 3 ] || feil "ikke akkurat 3 forsøk"
bestatt "vedvarende feil gir feilet jobb etter 3 forsøk"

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

# --- 9. rydd uten start: hopper over
( unset SB_PROJECT_ID SB_CONFIG_ORIG SB_CONFIG; cd "$TMP/a" && PATH="$TMP/bin:$PATH" LOGG="$TMP/logg" bash "$TMP/rydd.sh" ) > "$TMP/ut" 2>&1 || feil "rydd uten start skulle gå greit"
bestatt "rydd uten start gjør ingenting"

echo "OK: $ok sjekker"
