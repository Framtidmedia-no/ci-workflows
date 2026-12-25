#!/usr/bin/env bash
# Kilden for portsikker start (FRA-2339). Kjøres av action.yml via $GITHUB_ACTION_PATH, og er innlinet i
# .github/workflows/supabase-test.yml (tests/supabase-porter.test.sh sjekker at de er identiske).
set -euo pipefail
cfg=supabase/config.toml
[ -f "$cfg" ] || { echo "::error::$cfg finnes ikke (actionen støtter config.toml)"; exit 1; }
forsok_maks="${SB_FORSOK:-3}"
case "$forsok_maks" in ''|*[!0-9]*) echo "::error::forsok må være et positivt heltall"; exit 1 ;; esac
[ "$forsok_maks" -ge 1 ] || { echo "::error::forsok må være minst 1"; exit 1; }
# Images hentes fra ghcr.io: anonyme kall mot public.ecr.aws avvises på egne runnere («Data limit exceeded»).
# Rekkefølge: verdien jobben alt har, så input image-registry, så ghcr.io. GITHUB_ENV dekker `supabase test db`/`db lint` senere i jobben.
export SUPABASE_INTERNAL_IMAGE_REGISTRY="${SUPABASE_INTERNAL_IMAGE_REGISTRY:-${SB_IMAGE_REGISTRY:-ghcr.io}}"
echo "SUPABASE_INTERNAL_IMAGE_REGISTRY=$SUPABASE_INTERNAL_IMAGE_REGISTRY" >> "$GITHUB_ENV"
rydd_stack() {
  # Felles opprydding for én stack (FRA-2463), identisk i start.sh og stopp.sh: CLI-stopp, deretter alt med label
  # com.supabase.cli.project=<id> (containere, nettverk, volumer). Aldri docker prune på den delte daemonen.
  local id="$1" merke ids nett vol
  supabase stop --no-backup --project-id "$id" || true
  merke="com.supabase.cli.project=$id"
  ids="$(docker ps -aq --filter "label=$merke" || true)"
  [ -z "$ids" ] || printf "%s\n" "$ids" | xargs docker rm -f -v || true
  nett="$(docker network ls -q --filter "label=$merke" || true)"
  [ -z "$nett" ] || printf "%s\n" "$nett" | xargs docker network rm || true
  vol="$(docker volume ls -q --filter "label=$merke" || true)"
  [ -z "$vol" ] || printf "%s\n" "$vol" | xargs docker volume rm -f || true
}
# Unikt prosjekt-id: containere, nettverk og volumer får id-en i navnet, så to kjøringer deler aldri noe.
# FORMAT: <repo>-<run_id>-<attempt>-<8 hex>, HØYST 40 tegn. Supabase CLI kutter project_id til 40 tegn i label
# (com.supabase.cli.project) og navn; en lengre id gir en label som stopp ikke finner, og stacken blir liggende (FRA-2463).
# repo = repo-navnet normalisert til [a-zA-Z0-9_.-] (andre tegn blir «-»), starter med bokstav og kuttes så hele id-en får plass.
# Runner-navnet er ikke med: det tar plassen til repo-delen, og run_id + attempt + 8 hex er unikt per jobb.
repo="$(printf '%s' "${GITHUB_REPOSITORY##*/}" | tr -c 'a-zA-Z0-9_.-' '-')"
case "$repo" in [a-zA-Z]*) ;; *) repo="r$repo" ;; esac
hale="${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}-"
rom=$((40 - 8 - ${#hale} - 1))
[ "$rom" -ge 1 ] || rom=1
prefiks="$(printf '%s' "$repo" | cut -c1-"$rom")-${hale}"
id="${prefiks}$(printf '%04x%04x' "$RANDOM" "$RANDOM")"
orig="${RUNNER_TEMP:-/tmp}/config.orig.${GITHUB_RUN_ID}.$$.toml"
cp "$cfg" "$orig"
original_id="$(sed -n 's/^[[:space:]]*project_id[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$orig" | head -1)"
# Settes FØR start, så opprydding finner prosjektet også når start feiler halvveis.
{ echo "SB_PROJECT_ID=$id"; echo "SB_PROJECT_PREFIKS=$prefiks"; echo "SB_CONFIG_ORIG=$orig"; echo "SB_CONFIG=$PWD/$cfg"; } >> "$GITHUB_ENV"
# Seksjonen for e-postinnboksen heter [inbucket] i CLI 2.x og [local_smtp] fra 3.x (3.x avviser [inbucket]).
major="$(supabase --version 2>/dev/null | grep -oE '^[0-9]+' | head -1 || true)"
mailsek=local_smtp
{ [ -z "$major" ] || [ "$major" -ge 3 ]; } || mailsek=inbucket
bruk=" "
ledig() {
  # Tilfeldig port under Linux sitt ephemeral-område (32768+), ikke allerede lyttet på og ikke tildelt i denne kjøringen.
  local p
  while :; do
    p=$((20000 + (RANDOM * 32768 + RANDOM) % 12000))
    case "$bruk" in *" $p "*) continue ;; esac
    if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then continue; fi
    bruk="$bruk$p "; P=$p; return
  done
}
skriv_config() {
  ledig; api=$P; ledig; db=$P; ledig; shadow=$P; ledig; pooler=$P; ledig; studio=$P
  ledig; smtp=$P; ledig; smtp2=$P; ledig; pop3=$P; ledig; analytics=$P; ledig; insp=$P
  awk -v pid="$id" -v api="$api" -v db="$db" -v shadow="$shadow" -v pooler="$pooler" -v studio="$studio" \
      -v smtp="$smtp" -v smtp2="$smtp2" -v pop3="$pop3" -v analytics="$analytics" -v insp="$insp" -v mailsek="$mailsek" '
    BEGIN {
      print "project_id = \"" pid "\""
      n["api"] = "port"; v["api", "port"] = api
      n["db"] = "port shadow_port"; v["db", "port"] = db; v["db", "shadow_port"] = shadow
      n["db.pooler"] = "port"; v["db.pooler", "port"] = pooler
      n["studio"] = "port"; v["studio", "port"] = studio
      n["analytics"] = "port"; v["analytics", "port"] = analytics
      n["edge_runtime"] = "inspector_port"; v["edge_runtime", "inspector_port"] = insp
      # Bare nøkler CLI-en kjenner i hver tabell (ukjente nøkler gir parsefeil): local_smtp/mailpit har port,
      # eldre inbucket har også smtp_port og pop3_port.
      n["local_smtp"] = "port"; v["local_smtp", "port"] = smtp
      n["mailpit"] = "port"; v["mailpit", "port"] = smtp
      n["inbucket"] = "port smtp_port pop3_port"; v["inbucket", "port"] = smtp; v["inbucket", "smtp_port"] = smtp2; v["inbucket", "pop3_port"] = pop3
      sec = ""
    }
    /^[[:space:]]*project_id[[:space:]]*=/ && sec == "" { next }
    /^[[:space:]]*\[/ {
      print
      s = $0; sub(/^[[:space:]]*\[/, "", s); sub(/\][[:space:]]*(#.*)?$/, "", s)
      sec = s
      if (sec in n) {
        seen[sec] = 1
        m = split(n[sec], ks, " ")
        for (j = 1; j <= m; j++) print ks[j] " = " v[sec, ks[j]]
      }
      next
    }
    {
      if (sec in n) {
        m = split(n[sec], ks, " ")
        for (j = 1; j <= m; j++) if ($0 ~ ("^[[:space:]]*" ks[j] "[[:space:]]*=")) next
      }
      print
    }
    END {
      # Hver tjeneste må ha egne porter selv om config.toml ikke nevner den (standardporten kolliderer på delt daemon).
      if (!("api" in seen)) { print ""; print "[api]"; print "port = " api }
      if (!("db" in seen)) { print ""; print "[db]"; print "port = " db; print "shadow_port = " shadow }
      if (!("db.pooler" in seen)) { print ""; print "[db.pooler]"; print "port = " pooler }
      if (!("studio" in seen)) { print ""; print "[studio]"; print "port = " studio }
      if (!("analytics" in seen)) { print ""; print "[analytics]"; print "port = " analytics }
      if (!("edge_runtime" in seen)) { print ""; print "[edge_runtime]"; print "inspector_port = " insp }
      if (!("local_smtp" in seen) && !("mailpit" in seen) && !("inbucket" in seen)) {
        print ""; print "[" mailsek "]"; print "port = " smtp
        if (mailsek == "inbucket") { print "smtp_port = " smtp2; print "pop3_port = " pop3 }
      }
    }' "$orig" > "$cfg"
}
# Standard utelater tjenester som ikke påvirker skjemaet. auth, storage, realtime, postgrest og kong beholdes:
# migrasjonene kan referere til auth.users, storage.objects og realtime-publikasjonen.
ekskluder="${SB_EKSKLUDER-}"
startet=0
for forsok in $(seq 1 "$forsok_maks"); do
  skriv_config
  echo "Forsøk $forsok: prosjekt $id, api-port $api, db-port $db"
  if [ -n "$ekskluder" ]; then
    if supabase start -x "$ekskluder"; then startet=1; break; fi
  else
    if supabase start; then startet=1; break; fi
  fi
  # Mest sannsynlig portkollisjon i vinduet mellom sjekk og binding. Rydd egne rester (også halvstartede stacker
  # som `supabase stop` ikke tar) etter label, og prøv med nye porter.
  rydd_stack "$id"
done
if [ "$startet" != 1 ]; then
  echo "::error::supabase start feilet etter $forsok_maks forsøk"
  exit 1
fi
# Nøkler fra `supabase status` (nye CLI-er kaller dem PUBLISHABLE_KEY/SECRET_KEY, eldre ANON_KEY/SERVICE_ROLE_KEY).
status="$(supabase status -o env 2>/dev/null || true)"
hent() { printf '%s\n' "$status" | grep -m1 "^$1=" | cut -d= -f2- | tr -d '"' || true; }
anon="$(hent ANON_KEY)"; [ -n "$anon" ] || anon="$(hent PUBLISHABLE_KEY)"
service="$(hent SERVICE_ROLE_KEY)"; [ -n "$service" ] || service="$(hent SECRET_KEY)"
# Nøklene kreves bare når auth er på. Med [auth] enabled = false (FRA-1838) gir `supabase status` ingen nøkler, og de står tomme.
auth_paa="$(awk '/^[[:space:]]*\[/ { s = $0; sub(/^[[:space:]]*\[/, "", s); sub(/\][[:space:]]*(#.*)?$/, "", s); sec = s; next }
  sec == "auth" && /^[[:space:]]*enabled[[:space:]]*=[[:space:]]*false([[:space:]]|#|$)/ { av = 1 }
  END { print av ? "nei" : "ja" }' "$orig")"
if [ "$auth_paa" = ja ] && { [ -z "$anon" ] || [ -z "$service" ]; }; then
  echo "::error::supabase status ga ikke anon- og service_role-nøkkel"
  exit 1
fi
[ -z "$service" ] || echo "::add-mask::$service"
api_url="http://127.0.0.1:$api"
db_url="postgresql://postgres:postgres@127.0.0.1:$db/postgres"
studio_url="http://127.0.0.1:$studio"
inbucket_url="http://127.0.0.1:$smtp"
{
  echo "project-id=$id"
  echo "original-project-id=$original_id"
  echo "api-port=$api"
  echo "db-port=$db"
  echo "shadow-port=$shadow"
  echo "studio-port=$studio"
  echo "inbucket-port=$smtp"
  echo "pooler-port=$pooler"
  echo "api-url=$api_url"
  echo "db-url=$db_url"
  echo "studio-url=$studio_url"
  echo "inbucket-url=$inbucket_url"
  echo "anon-key=$anon"
  echo "service-role-key=$service"
} >> "$GITHUB_OUTPUT"
# Samme verdier som miljøvariabler, for E2E-apper som antar faste porter (54321/54322 ...) og leser dem fra miljøet.
{
  echo "SUPABASE_URL=$api_url"
  echo "SUPABASE_ANON_KEY=$anon"
  echo "SUPABASE_SERVICE_ROLE_KEY=$service"
  echo "SUPABASE_DB_URL=$db_url"
  echo "SUPABASE_API_PORT=$api"
  echo "SUPABASE_DB_PORT=$db"
  echo "SUPABASE_STUDIO_PORT=$studio"
  echo "SUPABASE_INBUCKET_PORT=$smtp"
  echo "SUPABASE_STUDIO_URL=$studio_url"
  echo "SUPABASE_INBUCKET_URL=$inbucket_url"
  echo "SUPABASE_ORIGINAL_PROJECT_ID=$original_id"
} >> "$GITHUB_ENV"
echo "Supabase kjører: prosjekt $id, api $api_url, db-port $db"
